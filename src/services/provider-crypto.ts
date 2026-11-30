const encoder = new TextEncoder();
async function key(secret: string): Promise<CryptoKey> {
  if (!secret) throw new Error('Encryption secret unavailable');
  const material = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: encoder.encode('vydy-provider-settings-v1'), info: encoder.encode('api-key-encryption') }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export async function encryptProviderKey(value: string, secret: string): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, await key(secret), encoder.encode(value));
  return JSON.stringify({ version: 1, nonce: btoa(String.fromCharCode(...nonce)), ciphertext: btoa(String.fromCharCode(...new Uint8Array(cipher))) });
}
export async function decryptProviderKey(value: string, secret: string): Promise<string> {
  const data = JSON.parse(value);
  if (data.version !== 1) throw new Error('Unsupported encrypted key');
  const bytes = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(data.nonce) }, await key(secret), bytes(data.ciphertext)));
}
