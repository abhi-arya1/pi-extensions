// Authenticated transports must not accept arbitrary destinations from settings.
export function requireTrustedOrigin(url: URL, trusted: string) {
  if (url.protocol !== 'https:' || url.origin !== trusted || url.username || url.password) {
    throw new Error('Untrusted credential destination. Request refused.');
  }
}
