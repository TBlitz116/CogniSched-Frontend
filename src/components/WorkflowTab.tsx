// "AI Workflow" tab on the TA dashboard.
//
// Layout: split-pane.
//   ▸ Left  = chat transcript + input box. The TA types natural-language requests
//             ("show pending requests", "find slots for Alex", "book #1") and the
//             backend AI responds.
//   ▸ Right = "canvas" — a contextual view that the AI decides to populate. It can
//             show the request queue, a student's history, candidate slot suggestions,
//             or a confirmation card before booking/declining.
//
// State flow:
//   1. User sends a message → POST /ta/workflow/chat with the full transcript.
//   2. Backend replies with { assistant_message, canvas, proposed_action }.
//        - canvas drives the right pane.
//        - proposed_action (if present) is a structured "about to do X" that the user
//          must explicitly confirm before we hit the booking/decline endpoint.
//   3. On confirm we call /ta/book or /ta/decline/:id and clear the pane.

import { useEffect, useRef, useState } from 'react'
import api from '../lib/api'
import BurnoutBadge from './BurnoutBadge'

// ── Types ─────────────────────────────────────────────────────────────────────
// All response shapes mirror the backend Pydantic models. Keep these in sync if the
// API changes.

type ChatRole = 'user' | 'assistant'
interface ChatMsg { role: ChatRole; content: string }

// Canvas variant: pending requests queue
interface RequestsCanvas {
  type: 'requests'
  data: { items: Array<{
    request_id: number; student_id: number; student_name: string;
    student_email: string | null; priority: number | null; topic: string | null;
    prompt_text: string; preferred_time_range: string | null; created_at: string;
  }> }
}

// Canvas variant: one student's full history (used to give context before booking)
interface HistoryCanvas {
  type: 'history'
  data: {
    student: { id: number; name: string }
    booked_meeting_count: number
    past_requests: Array<{ priority: number; topic: string; status: string; created_at: string }>
    past_tickets: Array<{ title: string; shared_with_professor: boolean; status: string }>
    past_decisions: Array<{ question: string; outcome: string | null }>
    recommendation: string | null
    reasoning: string | null
  }
}

// Canvas variant: ranked candidate slots returned by the cognitive-load scheduler
interface SlotsCanvas {
  type: 'slots'
  data: {
    request_id: number
    student: { id: number; name: string } | null
    prompt_text: string
    priority: number | null
    suggestions: Array<{
      slot: string; duration_minutes: number; score: number; rank: number;
      explanation?: { daily_cognitive_impact?: string; burnout_risk_after?: string; back_to_back?: boolean }
    }>
  }
}

// Canvas variant: TA's current cognitive load and 7-day burnout snapshot
interface CognitiveLoadCanvas {
  type: 'cognitive_load'
  data: {
    today_score: number
    burnout_risk: 'LOW' | 'MEDIUM' | 'HIGH'
    today_meeting_count: number
    upcoming_7d_meetings: number
    daily_scores: Array<{
      date: string
      score: number
      burnout_risk: string
      meeting_count: number
    }>
  }
}

// Discriminated union — the `type` field tells us which `data` shape to expect.
// `action` is a catch-all the backend may return; we render it via ActionCard.
type Canvas =
  | RequestsCanvas
  | HistoryCanvas
  | SlotsCanvas
  | CognitiveLoadCanvas
  | { type: 'action'; data: any }
  | null

// A pending action the user must confirm before we mutate anything server-side.
interface ProposedAction {
  kind: 'book' | 'decline' | 'decision'
  request_id: number
  student_name: string
  start_time?: string                // book only
  end_time?: string                  // book only
  simple?: boolean                   // book only — skips Meet link if true
  question_summary?: string          // decision only
  context?: string                   // decision only
  ta_recommendation?: string         // decision only
  options?: string[]                 // decision only
  summary: string                    // human-readable "what will happen"
}

interface ChatResponse {
  assistant_message: string
  canvas: Canvas
  proposed_action: ProposedAction | null
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// Compact date/time formatter used in canvas views, e.g. "Mon, Jan 5, 03:00 PM".
function fmt(iso: string) {
  return new Date(iso).toLocaleString(undefined, {
    weekday: 'short', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit',
  })
}

const PRIORITY_LABEL: Record<number, string> = { 1: 'P1', 2: 'P2', 3: 'P3', 4: 'P4' }

const INITIAL_GREETING: ChatMsg = {
  role: 'assistant',
  content: "Hi — ask me to pull up a student's history, find optimal slots, check your cognitive load, or draft a professor decision card. I'll work it out on the right.",
}

// ── Main ──────────────────────────────────────────────────────────────────────

export default function WorkflowTab() {
  // Chat history starts with an assistant greeting so the pane isn't empty.
  const [messages, setMessages] = useState<ChatMsg[]>([INITIAL_GREETING])
  const [input, setInput] = useState('')                                    // textarea content
  const [sending, setSending] = useState(false)                             // chat request in flight
  const [canvas, setCanvas] = useState<Canvas>(null)                        // current right-pane view
  const [pendingAction, setPendingAction] = useState<ProposedAction | null>(null) // confirmation card
  const [actionMsg, setActionMsg] = useState<string | null>(null)           // post-action success/error banner
  const [actionBusy, setActionBusy] = useState(false)                       // book/decline/decision request in flight
  const scrollRef = useRef<HTMLDivElement>(null)                            // chat scroll container

  // Restore persisted chat history from Redis on mount (best-effort).
  useEffect(() => {
    api.get<{ messages: ChatMsg[]; canvas: Canvas; proposed_action: ProposedAction | null }>('/ta/workflow/history')
      .then(({ data }) => {
        if (data.messages && data.messages.length > 0) {
          setMessages(data.messages)
        }
        if (data.canvas) setCanvas(data.canvas)
        if (data.proposed_action) setPendingAction(data.proposed_action)
      })
      .catch(() => {})
  }, [])

  // Auto-scroll to the bottom whenever new messages arrive or "Thinking…" toggles.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
  }, [messages, sending])

  // Clear local state + Redis session history so the TA can start a fresh thread.
  async function resetChat() {
    if (sending) return
    setMessages([INITIAL_GREETING])
    setCanvas(null)
    setPendingAction(null)
    setActionMsg(null)
    api.delete('/ta/workflow/history').catch(() => {})
  }

  // Send the user's typed message to the backend and merge the assistant reply +
  // canvas update + any proposed action into local state.
  async function send() {
    const text = input.trim()
    if (!text || sending) return                          // ignore empty / double submits

    // Optimistically append the user's message so the UI feels snappy.
    const next: ChatMsg[] = [...messages, { role: 'user', content: text }]
    setMessages(next)
    setInput('')
    setSending(true)
    setActionMsg(null)                                    // clear any old success banner

    try {
      const { data } = await api.post<ChatResponse>('/ta/workflow/chat', { messages: next })
      // Append assistant reply
      setMessages(prev => [...prev, { role: 'assistant', content: data.assistant_message || '(no reply)' }])
      // Update right pane if the AI returned a new canvas (we keep the old one if not)
      if (data.canvas) setCanvas(data.canvas)
      // Show or hide the confirmation card
      setPendingAction(data.proposed_action ?? null)
    } catch (e: any) {
      // Surface API errors inline so the user sees what went wrong without opening devtools.
      setMessages(prev => [...prev, { role: 'assistant', content: `Error: ${e?.response?.data?.detail ?? e.message}` }])
    } finally {
      setSending(false)
    }
  }

  // Fired when the TA clicks "Confirm book" / "Confirm decline" on the ActionCard.
  // Hits the real mutation endpoint — this is the only place we actually book/decline.
  async function confirmAction() {
    if (!pendingAction || actionBusy) return
    setActionBusy(true)
    setActionMsg(null)
    try {
      if (pendingAction.kind === 'book') {
        // Defensive — the AI should always include times for a book action.
        if (!pendingAction.start_time || !pendingAction.end_time) {
          throw new Error('Action missing times')
        }
        await api.post('/ta/book', {
          request_id: pendingAction.request_id,
          start_time: pendingAction.start_time,
          end_time: pendingAction.end_time,
          simple: pendingAction.simple ?? false,
        })
        setActionMsg(`Booked ${pendingAction.student_name} for ${fmt(pendingAction.start_time)}.`)
      } else if (pendingAction.kind === 'decision') {
        if (!pendingAction.question_summary) {
          throw new Error('Decision card missing question summary')
        }
        await api.post('/decisions/create', {
          request_id: pendingAction.request_id,
          question_summary: pendingAction.question_summary,
          context: pendingAction.context ?? '',
          ta_recommendation: pendingAction.ta_recommendation ?? '',
          options: pendingAction.options && pendingAction.options.length > 0
            ? pendingAction.options
            : ['Approve', 'Deny'],
        })
        setActionMsg(`Sent decision card for ${pendingAction.student_name} to your professor.`)
      } else {
        // Decline endpoint is a simple POST with no body.
        await api.post(`/ta/decline/${pendingAction.request_id}`)
        setActionMsg(`Declined request from ${pendingAction.student_name}.`)
      }
      // Clear the right pane so it's obvious the action consumed the state.
      setPendingAction(null)
      setCanvas(null)
    } catch (e: any) {
      setActionMsg(`Failed: ${e?.response?.data?.detail ?? e.message}`)
    } finally {
      setActionBusy(false)
    }
  }

  return (
    <div className="flex h-[calc(100vh-9rem)] divide-x divide-gray-200 bg-white">
      {/* ── Left: Chat ────────────────────────────────────────────── */}
      <div className="flex flex-col w-[420px] shrink-0">
        {/* Compact chat header with New chat reset */}
        <div className="flex items-center justify-between px-4 py-2.5 border-b border-gray-200 bg-white">
          <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">AI Co-pilot</span>
          <button
            onClick={resetChat}
            disabled={sending}
            className="text-xs text-gray-500 hover:text-indigo-600 disabled:opacity-50 transition"
          >
            New chat
          </button>
        </div>
        {/* Scrollable transcript */}
        <div ref={scrollRef} className="flex-1 overflow-auto p-4 space-y-3 bg-gray-50">
          {messages.map((m, i) => (
            <div
              key={i}
              className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-sm whitespace-pre-wrap ${
                m.role === 'user'
                  ? 'ml-auto bg-indigo-600 text-white'              // user msgs right-aligned, indigo
                  : 'bg-white border border-gray-200 text-gray-800' // assistant msgs left-aligned, white
              }`}
            >
              {m.content}
            </div>
          ))}
          {/* Lightweight "typing" indicator while we await the API */}
          {sending && (
            <div className="bg-white border border-gray-200 rounded-2xl px-4 py-2.5 text-sm text-gray-400">
              Thinking…
            </div>
          )}
        </div>

        {/* Composer — textarea + Send button */}
        <div className="border-t border-gray-200 p-3 bg-white">
          <div className="flex gap-2">
            <textarea
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => {
                // Enter sends, Shift+Enter inserts a newline (standard chat UX).
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  send()
                }
              }}
              rows={2}
              placeholder="Ask: 'show pending requests', 'how's my burnout risk?', 'draft a decision for request 12'…"
              className="flex-1 resize-none border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400"
              disabled={sending}
            />
            <button
              onClick={send}
              disabled={sending || !input.trim()}
              className="bg-indigo-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-indigo-700 disabled:opacity-50 self-end"
            >
              Send
            </button>
          </div>
        </div>
      </div>

      {/* ── Right: Canvas ─────────────────────────────────────────── */}
      <div className="flex-1 overflow-auto p-6 bg-white">
        {/* Empty-state hint when there's nothing for the right pane to show. */}
        {!canvas && !pendingAction && !actionMsg && (
          <div className="h-full flex items-center justify-center text-gray-400 text-sm">
            The right panel updates as the AI works.
          </div>
        )}

        {/* Success / error banner from the last book/decline */}
        {actionMsg && (
          <div className="mb-4 text-sm text-green-700 bg-green-50 border border-green-200 rounded-lg px-4 py-2">
            {actionMsg}
          </div>
        )}

        {/* Pick the right canvas view based on the discriminator field. */}
        {canvas?.type === 'requests' && <RequestsCanvasView c={canvas as RequestsCanvas} />}
        {canvas?.type === 'history' && <HistoryCanvasView c={canvas as HistoryCanvas} />}
        {canvas?.type === 'slots' && <SlotsCanvasView c={canvas as SlotsCanvas} />}
        {canvas?.type === 'cognitive_load' && <CognitiveLoadCanvasView c={canvas as CognitiveLoadCanvas} />}

        {/* Confirmation card is always rendered below the canvas when present. */}
        {pendingAction && (
          <ActionCard
            action={pendingAction}
            onConfirm={confirmAction}
            onCancel={() => setPendingAction(null)}
            busy={actionBusy}
          />
        )}
      </div>
    </div>
  )
}

// ── Canvas views ──────────────────────────────────────────────────────────────
// Each of these renders one canvas variant. They're plain presentation — no API
// calls — because the parent already fetched the data.

// Lists every pending student request the TA hasn't acted on yet.
function RequestsCanvasView({ c }: { c: RequestsCanvas }) {
  const items = c.data.items
  return (
    <div>
      <h2 className="text-lg font-semibold text-gray-900 mb-3">Pending requests ({items.length})</h2>
      {items.length === 0 ? (
        <p className="text-sm text-gray-500">No pending requests.</p>
      ) : (
        <div className="space-y-2">
          {items.map(r => (
            <div key={r.request_id} className="border border-gray-200 rounded-lg p-3 hover:border-indigo-300 transition">
              <div className="flex items-center gap-2 mb-1">
                <span className="text-xs font-mono bg-gray-100 px-1.5 py-0.5 rounded">#{r.request_id}</span>
                {r.priority != null && (
                  <span className="text-xs font-semibold px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700">
                    {PRIORITY_LABEL[r.priority] ?? `P${r.priority}`}
                  </span>
                )}
                <span className="text-sm font-medium text-gray-900">{r.student_name}</span>
                {r.topic && <span className="text-xs text-gray-500">· {r.topic}</span>}
              </div>
              <p className="text-sm text-gray-700">{r.prompt_text}</p>
              <p className="text-xs text-gray-400 mt-1">{fmt(r.created_at)}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// Renders a single student's history: past requests, tickets, decisions, plus the
// AI's recommendation about what the TA should do next.
function HistoryCanvasView({ c }: { c: HistoryCanvas }) {
  const d = c.data
  return (
    <div>
      <h2 className="text-lg font-semibold text-gray-900 mb-1">{d.student.name}</h2>
      <p className="text-xs text-gray-500 mb-4">{d.booked_meeting_count} meetings booked · {d.past_requests.length} past requests</p>

      {/* AI-generated recommendation, if any */}
      {d.recommendation && (
        <div className="border border-indigo-200 bg-indigo-50 rounded-lg p-3 mb-4">
          <p className="text-xs font-semibold text-indigo-700 uppercase tracking-wide mb-1">AI recommendation</p>
          <p className="text-sm font-medium text-gray-900">{d.recommendation}</p>
          {d.reasoning && <p className="text-xs text-gray-700 mt-1">{d.reasoning}</p>}
        </div>
      )}

      <Section title="Past requests">
        {d.past_requests.length === 0 ? <Empty /> : d.past_requests.map((r, i) => (
          <div key={i} className="text-sm text-gray-700 py-1.5 border-b border-gray-100 flex justify-between">
            <span>{PRIORITY_LABEL[r.priority] ?? `P${r.priority}`} · {r.topic} <span className="text-gray-400">· {r.status}</span></span>
            <span className="text-xs text-gray-400">{r.created_at}</span>
          </div>
        ))}
      </Section>

      <Section title="Past tickets">
        {d.past_tickets.length === 0 ? <Empty /> : d.past_tickets.map((t, i) => (
          <div key={i} className="text-sm text-gray-700 py-1.5 border-b border-gray-100">
            {t.title} <span className="text-xs text-gray-400">· {t.status}</span>
          </div>
        ))}
      </Section>

      <Section title="Past decisions">
        {d.past_decisions.length === 0 ? <Empty /> : d.past_decisions.map((p, i) => (
          <div key={i} className="text-sm text-gray-700 py-1.5 border-b border-gray-100">
            {p.question} <span className="text-xs text-gray-400">· {p.outcome ?? 'pending'}</span>
          </div>
        ))}
      </Section>
    </div>
  )
}

// Shows ranked candidate meeting slots returned by the cognitive-load scheduler.
function SlotsCanvasView({ c }: { c: SlotsCanvas }) {
  const d = c.data
  return (
    <div>
      <h2 className="text-lg font-semibold text-gray-900 mb-1">
        Optimal slots {d.student && `for ${d.student.name}`}
      </h2>
      <p className="text-sm text-gray-600 mb-4">{d.prompt_text}</p>

      {d.suggestions.length === 0 ? (
        <p className="text-sm text-gray-500">No viable slots — the AI couldn't find a good window.</p>
      ) : (
        <div className="space-y-2">
          {d.suggestions.map(s => (
            <div key={s.rank} className="border border-gray-200 rounded-lg p-3">
              <div className="flex items-center gap-2 mb-1">
                <span className="text-xs font-mono bg-gray-100 px-1.5 py-0.5 rounded">#{s.rank}</span>
                <span className="text-sm font-medium text-gray-900">{fmt(s.slot)}</span>
                <span className="text-xs text-gray-500">· {s.duration_minutes}m</span>
                <span className="ml-auto text-xs font-semibold text-indigo-700">score {s.score.toFixed(2)}</span>
              </div>
              {/* Optional explanation surfaced from the scheduler so the TA can see *why* */}
              {s.explanation && (
                <p className="text-xs text-gray-600">
                  Daily impact: {s.explanation.daily_cognitive_impact ?? '—'} · Burnout risk after: {s.explanation.burnout_risk_after ?? '—'}
                  {s.explanation.back_to_back ? ' · back-to-back' : ''}
                </p>
              )}
            </div>
          ))}
        </div>
      )}
      <p className="mt-4 text-xs text-gray-500">
        Ask in chat: "book #1" or "decline this request" — I'll surface a confirmation here.
      </p>
    </div>
  )
}

// Renders the TA's current cognitive load, burnout risk, and 7-day breakdown.
function CognitiveLoadCanvasView({ c }: { c: CognitiveLoadCanvas }) {
  const d = c.data
  const pct = Math.min(100, Math.max(0, d.today_score))
  const barColor =
    d.burnout_risk === 'HIGH' ? 'bg-red-500' :
    d.burnout_risk === 'MEDIUM' ? 'bg-amber-500' :
    'bg-green-500'

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-lg font-semibold text-gray-900">Your Cognitive Load</h2>
        <BurnoutBadge risk={d.burnout_risk} />
      </div>

      <div className="grid grid-cols-3 gap-3 mb-5">
        <div className="border border-gray-200 rounded-xl p-3 bg-gray-50">
          <p className="text-xs text-gray-500">Today's Score</p>
          <p className="text-2xl font-bold text-gray-900 mt-0.5">{d.today_score}</p>
          <div className="w-full h-1.5 bg-gray-200 rounded-full mt-2 overflow-hidden">
            <div className={`h-full ${barColor}`} style={{ width: `${pct}%` }} />
          </div>
        </div>
        <div className="border border-gray-200 rounded-xl p-3 bg-gray-50">
          <p className="text-xs text-gray-500">Meetings Today</p>
          <p className="text-2xl font-bold text-gray-900 mt-0.5">{d.today_meeting_count}</p>
        </div>
        <div className="border border-gray-200 rounded-xl p-3 bg-gray-50">
          <p className="text-xs text-gray-500">Next 7 Days</p>
          <p className="text-2xl font-bold text-gray-900 mt-0.5">{d.upcoming_7d_meetings}</p>
        </div>
      </div>

      <Section title="7-day score history">
        {d.daily_scores.length === 0 ? (
          <Empty />
        ) : (
          <div className="space-y-1.5">
            {d.daily_scores.map(day => (
              <div key={day.date} className="flex items-center justify-between text-sm py-1.5 border-b border-gray-100">
                <span className="text-gray-700 font-medium">{day.date}</span>
                <span className="text-xs text-gray-500">{day.meeting_count} meeting{day.meeting_count === 1 ? '' : 's'}</span>
                <span className="text-xs font-semibold text-indigo-700">Score {day.score}</span>
              </div>
            ))}
          </div>
        )}
      </Section>
    </div>
  )
}

// Confirmation gate. We *never* mutate server state directly from chat — the AI proposes,
// the TA confirms here. This protects against the model hallucinating a booking.
function ActionCard({ action, onConfirm, onCancel, busy }: {
  action: ProposedAction; onConfirm: () => void; onCancel: () => void; busy: boolean
}) {
  const titleLabel =
    action.kind === 'book' ? 'Book' :
    action.kind === 'decision' ? 'Send Decision Card for' :
    'Decline'
  const buttonLabel =
    action.kind === 'book' ? 'Confirm book' :
    action.kind === 'decision' ? 'Send to Professor' :
    'Confirm decline'

  return (
    <div className="border-2 border-amber-300 bg-amber-50 rounded-lg p-4 mt-4">
      <p className="text-xs font-semibold text-amber-700 uppercase tracking-wide mb-2">
        Confirm {action.kind}
      </p>
      <p className="text-sm text-gray-900 mb-1">
        <strong>{titleLabel}</strong> request from <strong>{action.student_name}</strong>
      </p>
      {action.kind === 'book' && action.start_time && action.end_time && (
        <p className="text-sm text-gray-700">{fmt(action.start_time)} → {fmt(action.end_time)}</p>
      )}
      {action.kind === 'decision' && (
        <div className="mt-2 bg-white border border-amber-200 rounded-lg p-3 space-y-1.5 text-xs text-gray-700">
          {action.question_summary && (
            <p className="font-semibold text-gray-900">{action.question_summary}</p>
          )}
          {action.ta_recommendation && (
            <p><span className="font-medium text-gray-800">TA recommendation:</span> {action.ta_recommendation}</p>
          )}
          {action.options && action.options.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-1">
              {action.options.map((opt, i) => (
                <span key={i} className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 font-medium">
                  {opt}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
      <p className="text-xs text-gray-600 mt-1">{action.summary}</p>
      <div className="flex gap-2 mt-3">
        <button
          onClick={onConfirm}
          disabled={busy}
          className="bg-amber-600 text-white px-4 py-1.5 rounded-lg text-sm font-medium hover:bg-amber-700 disabled:opacity-50"
        >
          {busy ? 'Working…' : buttonLabel}
        </button>
        <button
          onClick={onCancel}
          disabled={busy}
          className="border border-gray-300 px-4 py-1.5 rounded-lg text-sm font-medium hover:bg-gray-50"
        >
          Cancel
        </button>
      </div>
    </div>
  )
}

// Tiny presentational helper — a labelled section heading used inside HistoryCanvasView.
function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mb-4">
      <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">{title}</h3>
      {children}
    </div>
  )
}

// Placeholder shown inside a Section when the corresponding list is empty.
function Empty() {
  return <p className="text-sm text-gray-400 italic py-1">None.</p>
}
