# Webhooks

A webhook sends an HTTP request to a URL you choose when something happens in a
thread. Use one to post to a chat, start an automation, or wake a bot without
having it poll T3 Code.

## Add a webhook

Open **Settings → Webhooks** and choose **Add webhook**. To hear about one thread
only, use **Webhooks** in that thread's details panel.

Every webhook that matches an event gets it, so a thread can report to its own
webhook and to one for the whole environment. Threads started by subagents are
left out unless you include them.

After you create a webhook, T3 Code shows its signing secret once. Copy it to
your receiver. If you lose it, choose **New secret** in the webhook's menu; the
old one stops working at once.

Only someone who can manage access to the environment can see or change webhooks.
T3 Code treats the URL as a password and shows only its host and last characters.

## Choose events

| Event                   | Sent when                                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `thread.idle`           | The thread is done: nothing is queued, delegated or about to continue it (includes `"needs": "plan_review"` when a plan is ready to review) |
| `thread.needs_input`    | The agent asks a question or needs an approval                                                                                              |
| `thread.input_resolved` | That question or approval was settled                                                                                                       |
| `run.completed`         | One turn finished. The thread may still have more to do                                                                                     |
| `run.failed`            | One turn failed                                                                                                                             |
| `run.stopped`           | One turn was stopped                                                                                                                        |

To learn when work is finished, use `thread.idle`. It waits for queued messages and
delegated work, which the `run.*` events do not.

## Receive a request

The body is JSON:

```json
{
  "eventId": "evt_Yb3kq0u1n8r5s7w2x4z6Ac",
  "event": "thread.idle",
  "occurredAt": "2027-01-02T09:30:00.000Z",
  "sequence": 48213,
  "environmentId": "…",
  "projectId": "…",
  "threadId": "…",
  "parentThreadId": null,
  "runId": "…",
  "title": "Fix the login redirect",
  "trigger": "user",
  "outcome": "completed"
}
```

It carries no conversation text unless you turn that on for the webhook. Then
`snippet` has up to 500 characters from the start of the agent's last reply.
Credentials T3 Code knows are removed, but other private text or code can remain.

Requests follow [Standard Webhooks](https://www.standardwebhooks.com), so any of its
libraries can check them with your secret. Without a library, compute the
HMAC-SHA256 of `{webhook-id}.{webhook-timestamp}.{body}` with the base64-decoded part
of the secret after `whsec_`, and compare it with the value after `v1,` in
`webhook-signature`. Reject requests with an old timestamp.

Answer with any 2xx status within a few seconds. The same event can arrive more
than once, so ignore an `eventId` you have already handled.

## When a request is not accepted

T3 Code retries with growing pauses for up to an hour after the event, and keeps
later events for that webhook in order behind it. Events that are already more than
an hour old, for example because the computer was off, are not sent. Redirects are not
followed: use the final URL.

Choose **Deliveries** in the webhook's menu to see what was sent, and **Send test**
to try it now. A webhook turns itself off when the receiver answers 410 or when 10
events in a row are not accepted. Turn it back on with its switch.

Archiving a thread turns off its webhooks, and unarchiving turns them back on. Deleting a thread or project deletes them.
When you restore a backup as a new environment, its webhooks start turned off so that
the two do not both report. Turn on the ones you want there.

## Send to your own network

An address on the internet must use `https`. T3 Code asks before a webhook may reach the
environment's own machine or a private network, because such a request can reach
services that trust that network. What you allow applies to every webhook in the
environment and is listed in **Settings → Webhooks**, where you can take it back.

## Leave a ping in a thread

A ping is a note a thread has to deal with. It stays in the thread until someone
resolves or dismisses it, so it is not lost in the conversation. The thread's details
panel lists its **Pings**, and the thread shows how many are open.

A ping can come from three places:

- **Another thread.** An agent leaves one when it needs this thread to do something.
- **A watch.** An agent can ask to be told when another thread finishes, fails, stops
  or asks for input. A watch ends after the first event unless the agent made it
  lasting, and after 7 days at most unless the agent asked for longer.
- **A webhook task.** Choose **Create thread ping webhook** under **Ping sources** in
  the details panel, then send requests to its URL from another app. Each accepted
  request leaves one ping instead of starting a turn for itself. A request that
  repeats the task's duplicate request key is stored once. Without that key, the
  `webhook-id`, `X-GitHub-Delivery` or `Idempotency-Key` header is used. Such a task
  has no coalescing to set, because its pings already share one turn. While the thread
  is archived the sender gets `409` with `target_unavailable`, and nothing is stored.

When a ping arrives, T3 Code starts one turn to tell the agent, after a short pause
so that several pings share it. It never interrupts a running turn: the agent is
told when that turn ends. Resolving a ping whose sender asked to know tells the
sending thread. Only you can reopen a closed ping; closed pings are kept for 30 days.

A thread takes at most 200 open pings. After that, senders are refused until some
are resolved or dismissed. A watch that fires for a full thread leaves no ping, and
a one-time watch is still used up.

### When pings start too many turns

If pings, watches and webhooks start a thread 10 times in 10 minutes and you sent no
message in between, T3 Code pauses them for that thread and says so in the details
panel. Pings still arrive and stay open; they just start no turn. Choose **Resume**
to let them start turns again, or **Pause wakes** to stop them yourself. The
`thread.wakes_paused` webhook event reports an automatic pause.

A webhook task signed with Standard Webhooks (signature header `webhook-signature`)
must carry a `webhook-timestamp` within five minutes of when the request arrived.
