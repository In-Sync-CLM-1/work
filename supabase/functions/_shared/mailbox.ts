// Sign-in addresses that are not real mailboxes. Mail to them only bounces and
// uses up the daily email limit, so nothing is sent.
const NO_MAILBOX_DOMAINS = ['ajimos.in-sync.co.in'];

export function hasMailbox(email: string | null | undefined): boolean {
  if (!email) return false;
  return !NO_MAILBOX_DOMAINS.includes(email.split('@').pop()!.toLowerCase());
}
