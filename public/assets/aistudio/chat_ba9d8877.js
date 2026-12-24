'use strict';
/**
 * Google Chat — portage de UrlFetchApp.fetch vers fetch natif (Node >= 18).
 * Mêmes constructions d'URL que Code.gs : publication, réponse dans un fil,
 * suppression d'un message. Les erreurs réseau sont avalées (comme les
 * try/catch silencieux de Code.gs) pour ne jamais bloquer la logique métier.
 */
const WEBHOOK_URL = process.env.GCHAT_WEBHOOK_URL || '';

/**
 * Publie un message. Options :
 *  - threadName   : nom du fil ("spaces/xxx/messages/yyy") pour répondre dans le fil
 *  - replyInThread: ajoute messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD
 * Retourne { thread, name } comme le faisait JSON.parse(response.getContentText()).
 */
async function postMessage(text, opts) {
  opts = opts || {};
  if (!WEBHOOK_URL) {
    console.log('[chat] webhook non configuré — message non envoyé :', text);
    return { thread: '', name: '' };
  }
  let url = WEBHOOK_URL;
  const payload = { text: text };
  if (opts.threadName && opts.replyInThread) {
    url += '&messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD';
    payload.thread = { name: String(opts.threadName).trim() };
  }
  try {
    const res = await fetch(url, {
      method: 'post',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const result = await res.json().catch(() => null);
    return {
      thread: (result && result.thread && result.thread.name) || '',
      name: (result && result.name) || ''
    };
  } catch (e) {
    console.error('[chat] postMessage error:', e && e.message ? e.message : e);
    return { thread: '', name: '' };
  }
}

/** Portage de deleteChatMessage() : suppression par messageName (extraction key/token). */
async function deleteMessage(messageName) {
  if (!messageName || String(messageName).trim() === '') return;
  const keyMatch = WEBHOOK_URL.match(/key=([^&]*)/);
  const tokenMatch = WEBHOOK_URL.match(/token=([^&]*)/);
  if (!keyMatch || !tokenMatch) return;
  const delUrl = 'https://chat.googleapis.com/v1/' + messageName +
    '?key=' + keyMatch[1] + '&token=' + tokenMatch[1];
  try {
    await fetch(delUrl, { method: 'delete' });
  } catch (e) {
    console.error('[chat] deleteMessage error:', e && e.message ? e.message : e);
  }
}

module.exports = { WEBHOOK_URL, postMessage, deleteMessage };
