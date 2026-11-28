// Turns Instagram webhook payloads into replies.
import { findRule, render, pick, usesPlaceholder } from './rules.js';

export function createHandler({ config, getRules, ig, store, queue, log, self = {}, onEvent = () => {} }) {
  // onEvent receives { type: 'sent' | 'failed' | 'cooldown' | 'public_reply_failed', rule, trigger, who, text, error }
  const emit = (e) => {
    try {
      onEvent({ at: Date.now(), ...e });
    } catch {}
  };
  // self = { id, username } of the connected account, filled in at startup if available.
  const isSelf = (id, username) =>
    (id && (id === self.id || id === config.igUserId)) ||
    (username && self.username && username.toLowerCase() === self.username.toLowerCase());

  async function handleComment(accountId, v) {
    const commentId = v?.id;
    if (!commentId) return;
    const from = v.from || {};
    if (isSelf(from.id, from.username) || from.id === accountId) return; // never reply to ourselves
    if (store.hasSeen(`c:${commentId}`)) return;

    const rule = findRule(getRules(), { trigger: 'comment', text: v.text, mediaId: v.media?.id });
    if (!rule) {
      log.debug(`Comment ${commentId} matched no rule`);
      return;
    }

    const who = from.username ? `@${from.username}` : from.id || 'someone';
    const cooldownKey = `${rule.name}:${from.id || from.username}`;
    if ((from.id || from.username) && store.onCooldown(cooldownKey, rule.cooldownMinutes)) {
      log.info(`[${rule.name}] ${who} is on cooldown, skipping comment ${commentId}`);
      emit({ type: 'cooldown', rule: rule.name, trigger: 'comment', who, text: v.text });
      return;
    }

    store.markSeen(`c:${commentId}`);
    const vars = { username: from.username };
    try {
      await queue.run(() =>
        ig.sendMessage(accountId, { comment_id: commentId }, { text: render(pick(rule.dm), vars), link: rule.link }),
      );
      store.setCooldown(cooldownKey);
      log.info(`[${rule.name}] DM sent to ${who} (comment ${commentId})`);
      emit({ type: 'sent', rule: rule.name, trigger: 'comment', who, text: v.text });
    } catch (err) {
      store.unmarkSeen(`c:${commentId}`);
      log.error(`[${rule.name}] Failed to DM ${who}: ${err.message}`);
      emit({ type: 'failed', rule: rule.name, trigger: 'comment', who, text: v.text, error: err.message, code: err.details?.code });
      return;
    }

    if (rule.publicReply.length) {
      try {
        const res = await queue.run(() => ig.replyToComment(commentId, render(pick(rule.publicReply), vars)));
        if (res?.id) store.markSeen(`c:${res.id}`); // so our own reply never triggers a rule
      } catch (err) {
        log.warn(`[${rule.name}] DM sent, but public reply failed: ${err.message}`);
        emit({ type: 'public_reply_failed', rule: rule.name, trigger: 'comment', who, error: err.message, code: err.details?.code });
      }
    }
  }

  async function handleMessage(accountId, ev) {
    const msg = ev?.message;
    if (!msg || msg.is_echo || msg.is_deleted || msg.is_unsupported) return; // reads, reactions, our own sends
    const senderId = ev.sender?.id;
    if (!senderId || senderId === accountId || isSelf(senderId)) return;
    if (msg.mid && store.hasSeen(`m:${msg.mid}`)) return;

    let trigger = 'dm';
    if (msg.reply_to?.story) trigger = 'story_reply';
    else if ((msg.attachments || []).some((a) => a.type === 'story_mention')) trigger = 'story_mention';

    const rule = findRule(getRules(), { trigger, text: msg.text });
    if (!rule) {
      log.debug(`${trigger} from ${senderId} matched no rule`);
      return;
    }

    const cooldownKey = `${rule.name}:${senderId}`;
    if (store.onCooldown(cooldownKey, rule.cooldownMinutes)) {
      log.info(`[${rule.name}] ${senderId} is on cooldown, skipping`);
      emit({ type: 'cooldown', rule: rule.name, trigger, who: senderId, text: msg.text });
      return;
    }
    if (msg.mid) store.markSeen(`m:${msg.mid}`);

    const vars = {};
    if (usesPlaceholder(rule, 'username') || usesPlaceholder(rule, 'name')) {
      try {
        Object.assign(vars, await ig.getUserProfile(senderId));
      } catch (err) {
        log.debug(`Could not load profile for ${senderId}: ${err.message}`);
      }
    }

    try {
      await queue.run(() => ig.sendMessage(accountId, { id: senderId }, { text: render(pick(rule.dm), vars), link: rule.link }));
      store.setCooldown(cooldownKey);
      const who = vars.username ? '@' + vars.username : senderId;
      log.info(`[${rule.name}] Replied to ${trigger} from ${who}`);
      emit({ type: 'sent', rule: rule.name, trigger, who, text: msg.text });
    } catch (err) {
      if (msg.mid) store.unmarkSeen(`m:${msg.mid}`);
      log.error(`[${rule.name}] Failed to reply to ${senderId}: ${err.message}`);
      emit({ type: 'failed', rule: rule.name, trigger, who: senderId, text: msg.text, error: err.message, code: err.details?.code });
    }
  }

  return async function handlePayload(payload) {
    if (payload?.object !== 'instagram') {
      log.debug(`Ignoring webhook for object "${payload?.object}"`);
      return;
    }
    const jobs = [];
    for (const entry of payload.entry || []) {
      const accountId = String(config.igUserId || self.id || entry.id || 'me');
      for (const change of entry.changes || []) {
        if (change.field === 'comments' || change.field === 'live_comments') jobs.push(handleComment(accountId, change.value));
      }
      for (const ev of entry.messaging || []) jobs.push(handleMessage(accountId, ev));
    }
    const results = await Promise.allSettled(jobs);
    for (const r of results) if (r.status === 'rejected') log.error('Unexpected handler error:', r.reason);
  };
}
