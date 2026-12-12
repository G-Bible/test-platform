import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('frontend resolves a recreated backend through Docker DNS', () => {
  const config = readFileSync('nginx.conf', 'utf8')
  expect(config).toContain('resolver 127.0.0.11 valid=10s ipv6=off;')
  expect(config).toContain('set $backend_upstream backend:8000;')
  expect(config).toContain('proxy_pass http://$backend_upstream;')
  expect(config).not.toContain('proxy_pass http://backend:8000')
})
