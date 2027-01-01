import crypto from 'node:crypto'

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

export function signV2({ rawBody, secret, timestamp, direction, method, path, bearer = '' }) {
  const canonical = ['v2', direction, `${method.toUpperCase()} ${path}`, timestamp, sha256(rawBody), sha256(bearer)].join('\n')
  return crypto.createHmac('sha256', secret).update(canonical).digest('hex')
}
