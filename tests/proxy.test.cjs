const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const { NextRequest } = require('next/server')

async function fixture() {
  const jwt = await import('next-auth/jwt')
  const env = { MCP_API_TOKEN: 'test-token-for-proxy-security', NEXTAUTH_SECRET: 'test-session-encryption-secret-for-proxy' }
  const { outputText } = ts.transpileModule(readFileSync(resolve(__dirname, '../src/proxy.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  })
  const exports = {}
  vm.runInNewContext(outputText, {
    exports, require: name => name === 'next-auth/jwt' ? jwt : require(name), process: { env }, URL,
  })
  const request = (path, headers = {}) => exports.proxy(new NextRequest(`https://fitness.example${path}`, { headers }))
  return { request, env, jwt }
}

test('Node-based Proxy preserves public paths and denies unauthenticated protected requests', async () => {
  const { request, env } = await fixture()
  for (const path of ['/login', '/api/auth/session', '/api/mcp/mcp']) {
    assert.equal((await request(path)).headers.get('x-middleware-next'), '1')
  }
  assert.equal((await request('/api/workouts')).status, 401)
  const redirect = await request('/health')
  assert.equal(redirect.status, 307)
  assert.equal(redirect.headers.get('location'), 'https://fitness.example/login?callbackUrl=%2Fhealth')
  for (const headers of [{ Authorization: 'Bearer invalid' }, { 'x-api-key': env.MCP_API_TOKEN }]) {
    assert.equal((await request('/api/workouts', headers)).status, 401)
  }
  assert.equal((await request(`/api/workouts?token=${env.MCP_API_TOKEN}`)).status, 401)
  assert.equal((await request('/api/workouts', { Authorization: `Bearer ${env.MCP_API_TOKEN}` })).headers.get('x-middleware-next'), '1')
  assert.equal((await request('/health', { Authorization: `Bearer ${env.MCP_API_TOKEN}` })).status, 307)
})

test('Node-based Proxy verifies real encrypted sessions and rejects expired or tampered cookies', async () => {
  const { request, env, jwt } = await fixture()
  for (const cookieName of ['authjs.session-token', '__Secure-authjs.session-token']) {
    const token = await jwt.encode({ token: { sub: 'test-user' }, secret: env.NEXTAUTH_SECRET, salt: cookieName, maxAge: 3600 })
    assert.equal((await request('/health', { Cookie: `${cookieName}=${token}` })).headers.get('x-middleware-next'), '1')
    const tampered = token.slice(0, -8) + 'tampered'
    assert.equal((await request('/api/workouts', { Cookie: `${cookieName}=${tampered}` })).status, 401)
    const expired = await jwt.encode({ token: { sub: 'test-user' }, secret: env.NEXTAUTH_SECRET, salt: cookieName, maxAge: -120 })
    assert.equal((await request('/api/workouts', { Cookie: `${cookieName}=${expired}` })).status, 401)
  }
})
