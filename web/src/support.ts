// Where someone who likes the app can pay something towards its development: a page of PayPal, opened only when
// they click. It lives here and never in the text files (a test forbids the publisher's name in texts).

/**
 * The address of the payment page; null while there is none, then the app shows no link at all. The page itself asks
 * nothing of the other site: no picture, no script, only this address behind a link. A PayPal.Me page takes single
 * payments only, which is what the publisher wants: nothing recurring.
 */
export const SUPPORT_URL: string | null = 'https://paypal.me/polarbalance';
