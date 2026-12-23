/**
 * account-setup.ts — tells a new person once that the first file has to wait.
 *
 * The agent makes and shares files from its own Google account, which is
 * requested on a person's first message and then takes a while to exist.
 */

export type AccountStatus = 'none' | 'requested' | 'active' | 'excluded';

export const ACCOUNT_SETUP_NOTICE =
  "I'm setting up my own Google account so I can make files and share them " +
  'with you. This happens once and can take 30 to 60 minutes. You don\'t need ' +
  'to do anything, and you can ask me questions in the meantime. If you need a ' +
  'file, ask for it after that.';

/**
 * Save the status of an account check, and send the notice if this check is
 * the one that requested the account. Later checks find 'requested' saved, so
 * the notice needs the save to work.
 */
export async function saveAccountStatus(
  previous: AccountStatus | undefined,
  status: 'active' | 'requested',
  save: (status: 'active' | 'requested') => Promise<boolean>,
  sendNotice: () => Promise<void>
): Promise<void> {
  const isFirstRequest =
    status === 'requested' && (previous ?? 'none') === 'none';
  if ((await save(status)) && isFirstRequest) await sendNotice();
}
