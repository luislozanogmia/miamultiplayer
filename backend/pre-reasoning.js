'use strict';

// The pre-reasoning check (hermes-plugins/mia-pre-reasoning). The agent calls
// the `pre_reasoning` tool before it answers; the trace it gets back is a tool
// result, which never reaches the chat. All the app keeps is one yes/no per
// reply: did a check finish with a trace during this turn. That becomes the
// small "Reasoning boosted" label on the reply.
const { extractToolActivity } = require('./agent-activity');

const TOOL = 'pre_reasoning';
const LABEL = 'Reasoning boosted';

// tracker() -> { onEvent(type, payload), metadata() }
// Counts only a completed call that worked: a refused form (too short) or a
// missing engine comes back as an error and adds no label.
function tracker() {
  let boosted = false;
  return {
    onEvent(type, payload) {
      const activity = extractToolActivity(type, payload);
      if (activity && activity.phase === 'complete' && activity.tool === TOOL && activity.ok) boosted = true;
    },
    metadata() {
      return boosted ? { reasoningBoosted: true } : {};
    },
  };
}

module.exports = { TOOL, LABEL, tracker };
