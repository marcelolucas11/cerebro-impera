/**
 * Takes this browser off the notices on the phone. Signing out ends them on the server too
 * (D98); this stops the browser from keeping a subscription nobody uses, so whoever signs in
 * next chooses for themselves.
 */
export async function stopPushHere(): Promise<void> {
  try {
    if (!('serviceWorker' in navigator)) return;
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    await subscription?.unsubscribe();
  } catch {
    // Nothing more to do here: the server already stopped sending when the session ended.
  }
}
