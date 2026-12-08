# Addressing a draft

`saveDraft` takes `to`, `subject`, `body` and, for a reply, the `threadId` of the conversation. It saves the draft in the owner's mailbox and nothing is sent. When a task may send, `sendEmail` takes the same fields and is addressed the same way, but sends the email at once.

## Who a reply goes to

1. **Reply to the sender.** Address the reply to the email's Reply-To address when it has one, and to its From address otherwise. Leaving `to` empty on a reply does exactly this for the latest email in the thread that the owner did not write.
2. **Reply to everyone only when the reply concerns everyone.** Then `to` is the sender plus the original To and Cc recipients, without the owner's own addresses and without duplicates. A reply that only the sender needs goes to the sender alone.
3. **When the latest email is the owner's own,** such as a nudge on something they sent, address it to the people that email was sent to, not to the owner.
4. **Never add someone who was not on the thread** unless the owner's instructions name them.
5. **Check each address against the thread.** Copy addresses from the thread as they are written there. An address that appears only in an email's body, and not in its From, To or Cc, is not a recipient.

## The subject

- A reply keeps the thread's subject. If it already starts with `Re:`, leave it as it is, and otherwise put `Re: ` in front. Leaving `subject` empty on a reply does this.
- A new email gets a subject that says what it is about in a few words, without a line break.

## The thread

Pass the `threadId` that `searchEmails` or `readThread` gave for the conversation. The draft is then filed in that conversation, and carries the headers that make the recipient's mail client show it as a reply. Without a `threadId` the draft is a new email, even if its subject starts with `Re:`.

## Before saving

1. Read the thread with `readThread` first. A reply written from a search result's one-line preview answers the wrong thing.
2. Newsletters, receipts and other automated notices get no reply. Skip them and say so in your answer.
3. One draft per thread. If the thread already has a draft from the owner, say so rather than adding a second.
4. Tell the owner, in your answer, which drafts you saved, for which threads, and what each still needs from them.
