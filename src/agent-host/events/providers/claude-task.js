// Claude Code sends system/api_retry before it retries a failed API request and
// names that failure in `error`. Only that documented event, sent inside the
// initialized session, is not a failure. If retries run out, later events fail.
function isApiRetryNotice(state, event) {
  return event.type === 'system' && event.subtype === 'api_retry'
    && event.session_id === state.sessionId
    && typeof event.error === 'string' && typeof event.uuid === 'string'
    && Number.isSafeInteger(event.attempt) && Number.isSafeInteger(event.max_retries)
    && Number.isSafeInteger(event.retry_delay_ms)
    && (event.error_status === null || Number.isSafeInteger(event.error_status));
}

// A task result must close the same fresh session. Assistant text and
// Codex-shaped terminal events cannot substitute for a Claude result.
export function consumeClaudeTaskEvent(state, event) {
  if (state.terminal) throw new Error('Claude output after terminal result');
  if (event.session_id !== undefined) {
    if (typeof event.session_id !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/u.test(event.session_id)
        || (state.observedSessionId && event.session_id !== state.observedSessionId)) throw new Error('Claude session mismatch');
    state.observedSessionId = event.session_id;
  }
  if (event.type === 'system' && event.subtype === 'init') {
    if (state.sessionId || typeof event.session_id !== 'string'
        || !/^[A-Za-z0-9_-]{1,256}$/u.test(event.session_id)) throw new Error('invalid Claude session initialization');
    state.sessionId = event.session_id;
  }
  if (!state.sessionId && event.type !== 'system') throw new Error('Claude event before initialization');
  if (event.type === 'error' || (event.error && !isApiRetryNotice(state, event))) throw new Error('Claude native failure');
  if (event.type !== 'result') return;
  if (!state.sessionId || event.session_id !== state.sessionId || event.subtype !== 'success'
      || event.is_error !== false || !Array.isArray(event.permission_denials)
      || event.permission_denials.length !== 0) throw new Error('invalid Claude terminal result');
  // Native structured output is the machine contract; result may be human prose.
  // A present but invalid structured field must never fall back to result text.
  const structured = Object.hasOwn(event, 'structured_output');
  if (structured && (!event.structured_output || typeof event.structured_output !== 'object'
      || Array.isArray(event.structured_output))) throw new Error('invalid Claude structured output');
  const finalOutput = structured ? JSON.stringify(event.structured_output) : event.result;
  if (typeof finalOutput !== 'string' || Buffer.byteLength(finalOutput) > 65536) {
    throw new Error('invalid Claude terminal result');
  }
  state.terminal = true;
  state.finalOutput = finalOutput;
}
