// eslint-disable-next-line import/order
import { otelSDK, registerMemoryMetrics } from './tracer'
import 'reflect-metadata'
import type { RestAgentModules, RestMultiTenantAgentModules } from './cliAgent'
import type { ApiError } from './errors'
import type { ServerConfig } from './utils/ServerConfig'
import type { Response as ExResponse, Request as ExRequest, NextFunction, ErrorRequestHandler } from 'express'

import { Agent } from '@credo-ts/core'
import { TenantAgent } from '@credo-ts/tenants'
import { ValidateError } from '@tsoa/runtime'
import bodyParser from 'body-parser'
import cors from 'cors'
import dotenv from 'dotenv'
import express from 'express'
import { rateLimit } from 'express-rate-limit'
import * as fs from 'fs'
import { generateHTML, serve } from 'swagger-ui-express'
import { container } from 'tsyringe'

import { setDynamicApiKey } from './authentication'
import { BINDING_ERROR_CODES } from './controllers/openid4vc/holder/credentialBindingOptions'
import { ErrorMessages } from './enums'
import { BaseError } from './errors/errors'
import { basicMessageEvents } from './events/BasicMessageEvents'
import { connectionEvents } from './events/ConnectionEvents'
import { credentialEvents } from './events/CredentialEvents'
import { proofEvents } from './events/ProofEvents'
import { questionAnswerEvents } from './events/QuestionAnswerEvents'
import { reuseConnectionEvents } from './events/ReuseConnectionEvents'
import { openId4VcIssuanceSessionEvents } from './events/openId4VcIssuanceSessionEvents'
import { openId4VcVerificationSessionEvents } from './events/openId4VcVerificationSessionEvents'
import { RegisterRoutes } from './routes/routes'
import { SecurityMiddleware } from './securityMiddleware'
import { validateAuthConfig } from './utils/auth'

dotenv.config()

export const setupServer = async (
  agent: Agent<RestMultiTenantAgentModules | RestAgentModules>,
  config: ServerConfig,
  apiKey?: string,
) => {
  if (process.env.OTEL_ENABLED === 'true') {
    await otelSDK.start()
    registerMemoryMetrics()
    agent.config.logger.info('OpenTelemetry SDK started')
  } else {
    agent.config.logger.info('OpenTelemetry SDK disabled (set OTEL_ENABLED=true to enable)')
  }
  validateAuthConfig()
  container.registerInstance(Agent, agent as Agent)
  fs.writeFileSync('config.json', JSON.stringify(config, null, 2))

  const app = config.app ?? express()
  if (config.cors) app.use(cors())

  if (config.socketServer || config.webhookUrl) {
    questionAnswerEvents(agent, config)
    basicMessageEvents(agent, config)
    connectionEvents(agent, config)
    credentialEvents(agent, config)
    openId4VcIssuanceSessionEvents(agent, config)
    openId4VcVerificationSessionEvents(agent, config)
    proofEvents(agent, config)
    reuseConnectionEvents(agent, config)
  }

  // Use body parser to read sent json payloads
  app.use(
    bodyParser.urlencoded({
      extended: true,
      limit: process.env.APP_URL_ENCODED_BODY_SIZE ?? '5mb',
    }),
  )

  setDynamicApiKey(apiKey ? apiKey : '')

  app.use(bodyParser.json({ limit: process.env.APP_JSON_BODY_SIZE ?? '5mb' }))
  app.use('/docs', serve, (_req: ExRequest, res: ExResponse, next: NextFunction) => {
    import('./routes/swagger.json')
      .then((swaggerJson) => {
        res.send(generateHTML(swaggerJson))
      })
      .catch(next)
  })
  const windowMs = Number(process.env.windowMs)
  const maxRateLimit = Number(process.env.maxRateLimit)
  const limiter = rateLimit({
    windowMs, // 1 second
    max: maxRateLimit, // max 800 requests per second
  })

  // apply rate limiter to all requests
  app.use(limiter)

  // Key import sessions create an RSA key pair each, so they get a much tighter budget than the global limiter.
  const keyImportLimiter = rateLimit({
    windowMs: Number(process.env.KEY_IMPORT_WINDOW_MS) || 60_000,
    max: Number(process.env.KEY_IMPORT_RATE_LIMIT) || 30,
    standardHeaders: true,
    legacyHeaders: false,
  })
  app.use('/dids/import/session', keyImportLimiter)

  // Note: Having used it above, redirects accordingly
  app.use((req, res, next) => {
    if (req.url == '/') {
      res.redirect('/docs')
      return
    }
    next()
  })

  app.use(async (req: ExRequest, res: ExResponse, next: NextFunction) => {
    res.on('finish', async () => {
      await endTenantSessionIfActive(req)
    })
    next()
  })

  const securityMiddleware = new SecurityMiddleware()
  app.use(securityMiddleware.use)
  RegisterRoutes(app)

  app.use((async (err: unknown, req: ExRequest, res: ExResponse, next: NextFunction): Promise<ExResponse | void> => {
    // End tenant session if active
    if (err instanceof ValidateError) {
      // tsoa rejects an unknown binding.mode with 422. The contract requires a stable 400 for this user choice.
      const invalidBindingMode = Object.keys(err.fields ?? {}).some(
        (field) => field.includes('binding') && field.endsWith('.mode'),
      )
      if (invalidBindingMode) {
        const message = `${BINDING_ERROR_CODES.INVALID_BINDING_MODE}: binding.mode must be 'new-key' or 'existing-did'`
        agent.config.logger.warn(`Caught invalid credential binding mode for ${req.path}`)
        return res.status(400).json({
          message,
          details: { 'body.binding.mode': { message } },
        })
      }
      // Never log or echo `err.fields[].value`: for a key import request it contains the private key.
      const details = Object.fromEntries(
        Object.entries(err.fields ?? {}).map(([name, field]) => [
          name,
          { message: (field as { message?: string })?.message ?? 'Invalid value' },
        ]),
      )
      agent.config.logger.warn(`Caught Validation Error for ${req.path}: ${Object.keys(details).join(', ')}`)
      return res.status(422).json({
        message: 'Validation Failed',
        details,
      })
    } else if (err instanceof BaseError) {
      return res.status(err.statusCode).json({
        message: err.message,
      })
    } else if (err instanceof Error) {
      // Extend the Error type with custom properties
      const error = err as Error & { statusCode?: number; status?: number; stack?: string }
      if (error.status === 401) {
        return res.status(401).json({
          message: `Unauthorized`,
          details: err.message !== ErrorMessages.Unauthorized ? err.message : undefined,
        } satisfies ApiError)
      }
      const statusCode = error.statusCode || error.status || 500
      return res.status(statusCode).json({
        message: error.message || 'Internal Server Error',
      })
    }
    next()
  }) as ErrorRequestHandler)

  return app
}

async function endTenantSessionIfActive(request: ExRequest) {
  if ('agent' in request) {
    const agent = request?.agent
    if (agent instanceof TenantAgent) {
      agent.config.logger.debug(`Ending tenant session for tenant:: ${agent.context.contextCorrelationId}`)
      // TODO: we can also not wait for the ending of session
      // This can further imporve the response time
      await agent.endSession()
    }
  }
}
