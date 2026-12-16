import { ApolloServerPluginLandingPageGraphQLPlayground } from 'apollo-server-core'
import { ApolloServer } from 'apollo-server-lambda'
import { APIGatewayProxyHandler } from 'aws-lambda'
import cors, { CorsOptions } from 'cors'
import express from 'express'
import { applyMiddleware } from 'graphql-middleware'
import { ApolloArmor } from '@escape.tech/graphql-armor'
import { GraphQLError } from 'graphql'

import { makeExecutableSchema } from '@graphql-tools/schema'
import { Context, gqlSchema, LambdaContext, User } from '@lara/api'

import { FrontendUrl } from './constants'
import { isDebug, permissions } from './permissions'
import { userById } from './repositories/user.repo'
import { resolvers } from './resolvers'
import { handleAuthorizeRequest } from './routes/authorize'
import { validateJWT } from './services/oauth.service'
import { parseBearerAuth } from './utils/security'
import { handleAvatarDeletion, handleAvatarUpload } from './routes/avatar'

type ApolloServerPlugin = ReturnType<typeof ApolloServerPluginLandingPageGraphQLPlayground>

const { STAGE, AUTH_HEADER } = process.env
const enableDevelopmentTools = STAGE === 'dev' && isDebug()

if (!AUTH_HEADER) {
  throw new Error("Missing Environment Variable: 'AUTH_HEADER'")
}

export const authHeader = AUTH_HEADER

/**
 * Fetches a user by the auth header in bearer format
 * @param auth Header string
 * @returns User or nothing
 */
const userByBearer = async (auth: string): Promise<User | undefined> => {
  const token = parseBearerAuth(auth)
  const payload = validateJWT(token)

  if (!payload) {
    return
  }

  return userById(payload.sub)
}

const schema = applyMiddleware(
  makeExecutableSchema({
    typeDefs: gqlSchema,
    resolvers,
  }),
  permissions
)

const armor = new ApolloArmor({
  blockFieldSuggestion: { enabled: true },
  maxAliases: { enabled: true, n: 10 },
})

const protection = armor.protect()

const MAX_QUERY_CHARACTERS = 10000

const characterLimitPlugin: ApolloServerPlugin = {
  async requestDidStart() {
    return {
      async didResolveSource({ source }) {
        if (source.length > MAX_QUERY_CHARACTERS) {
          throw new GraphQLError(`Query exceeds maximum length of ${MAX_QUERY_CHARACTERS} characters`, {
            extensions: { code: 'BAD_USER_INPUT' },
          })
        }
      },
    }
  },
}

const errorLoggingPlugin: ApolloServerPlugin = {
  async requestDidStart() {
    return {
      async didEncounterErrors({ errors, operationName }) {
        for (const err of errors) {
          console.error('GraphQL execution error', {
            operationName,
            message: err.message,
            path: err.path,
            originalMessage: err.originalError?.message,
          })
        }
      },
    }
  },
}

const apolloServer = new ApolloServer({
  schema,
  ...protection,
  introspection: false,
  allowBatchedHttpRequests: false,
  formatError: (err) => ({
    message:
      err.extensions?.code === 'INTERNAL_SERVER_ERROR' || err.extensions?.exception
        ? 'Internal server error'
        : err.message,
  }),
  plugins: [
    ...protection.plugins,
    characterLimitPlugin,
    errorLoggingPlugin,
    ...(enableDevelopmentTools
      ? [
          ApolloServerPluginLandingPageGraphQLPlayground({
            endpoint: `/${STAGE}/graphql`,
          }),
        ]
      : []),
  ],
  context: async ({ event, express }: LambdaContext): Promise<Context> => {
    let user: User | undefined

    const header = event.headers.Authorization || event.headers.authorization

    if (header) {
      user = await userByBearer(header)
    }

    express.res.setHeader(authHeader, String(Boolean(user)))

    return {
      express,
      event,
      currentUser: user,
    }
  },
})

const corsOptions: CorsOptions = {
  credentials: true,
  exposedHeaders: ['Authorization', authHeader],
  origin: FrontendUrl,
  methods: '*',
  allowedHeaders: '*',
}

export const server: APIGatewayProxyHandler = apolloServer.createHandler({
  expressAppFromMiddleware(middleware) {
    const app = express()

    app.use(cors(corsOptions))

    app.post('/oauth/token', handleAuthorizeRequest)
    app.post('/avatar', handleAvatarUpload)
    app.delete('/avatar', handleAvatarDeletion)

    app.use(middleware)

    return app
  },
  expressGetMiddlewareOptions: {
    cors: corsOptions,
  },
})
