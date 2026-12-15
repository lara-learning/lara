const { describe, expect, it } = require('@jest/globals')
const { gqlSchema } = require('@lara/api')
const { buildSchema, parse, validate } = require('graphql')
const { server } = require('../handler')

const request = async (body) => {
  const event = {
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
    httpMethod: 'POST',
    isBase64Encoded: false,
    path: '/',
    requestContext: { identity: { sourceIp: '127.0.0.1' }, requestId: 'test', stage: 'dev' },
  }
  const response = await server(event, {}, () => {})
  return { status: response.statusCode, body: JSON.parse(response.body) }
}

describe('GraphQL security', () => {
  it('disables introspection', async () => {
    const response = await request({ query: '{ __schema { queryType { name } } }' })
    expect(response.body.errors).toBeDefined()
    expect(response.body.data).toBeUndefined()
  })

  it('limits query length before parsing', async () => {
    const atLimit = await request({ query: '{ __typename }'.padEnd(10000) })
    expect(atLimit.body.data).toEqual({ __typename: 'Query' })

    const overLimit = await request({ query: '!'.padEnd(10001) })
    expect(overLimit.body.errors).toBeDefined()
    expect(JSON.stringify(overLimit.body)).toContain('Query exceeds maximum length')

    const validOverLimit = await request({ query: '{ __typename }'.padEnd(10001) })
    expect(validOverLimit.body.errors).toBeDefined()
  })

  it('rejects batched requests', async () => {
    const response = await request([{ query: '{ __typename }' }, { query: '{ __typename }' }])
    expect(response.status).toBe(400)
  })

  it('rejects more than ten aliases', async () => {
    const query = (count) => `{ ${Array.from({ length: count }, (_, index) => `a${index}: __typename`).join(' ')} }`
    const atLimit = await request({ query: query(10) })
    expect(Object.keys(atLimit.body.data)).toHaveLength(10)

    const overLimit = await request({ query: query(11) })
    expect(overLimit.body.errors).toBeDefined()
    expect(overLimit.body.data).toBeUndefined()
  })

  it('does not suggest field names', async () => {
    const query = '{ configur { __typename } }'
    expect(validate(buildSchema(gqlSchema), parse(query))[0].message).toContain('Did you mean')
    const response = await request({ query })
    expect(response.body.errors).toBeDefined()
    expect(JSON.stringify(response.body)).toContain('Cannot query field')
    expect(JSON.stringify(response.body)).not.toContain('Did you mean')
  })
})
