# Current session query

Open the model selection menu in the composer. The **Current session query** switch sits next to **Agent teamwork** (Agent Teams). One click turns the tools on or off for this session. Other sessions keep their own settings.

The tools are off by default (`defaultEnabled: false`). While off, their definitions use zero tokens. Once enabled, the tools are available on the next model request. Even after DSH compacts the conversation, you can ask the agent to check an earlier decision.

> Find my original message about the retry limit. Quote the number I gave and tell me which summary replaced it.

## Recover a detail after compaction

1. **Find the message.** The agent calls `current_session_search` with `query` set to `retry limit` and `fields` set to `["prompt"]` to search your messages. Search covers indexed history before the current step. Use the event number (`seq`) beside the relevant snippet. A title match has no event number.
2. **Check the original.** If the hit says `seq 42`, the agent calls `current_session_event_read` with `seq` set to `42`. It returns the event as JSON. Optional `before` and `after` counts add summaries of neighboring events. Both default to zero.
3. **Follow the replacement.** The agent calls `current_session_event_trace` with the same `seq` to see the replacement chain, sources and derived events. If you already know the sequence number of a compaction checkpoint, trace it to find the event numbers it replaced, then read the relevant originals.

## Scope and limits

- The tools are read-only. Each call uses the calling agent’s session and checks the session ID in the result. You cannot supply a `session_id` or look up another session, even in the same workspace. Retrieved text and raw events become visible to the agent.
- Full-text search requires an enabled `ctx.sessionSearch` service. If it is unavailable, the agent can still read or trace a known `seq` through `ctx.sessionQuery`.
- Only indexed fields are searchable. If the host rejects a field filter, omit `fields` to search its default fields. If a read exceeds the host’s window limit, reduce `before` or `after`.
- If the index is incomplete, a search may miss messages. If results reach the limit, narrow the query with `fields`, `seq_from` and `seq_to`, or `time_from` and `time_to`. Time bounds use ISO 8601 with `Z` or a time zone offset.
