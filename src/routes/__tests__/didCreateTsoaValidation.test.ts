import express from 'express'
import request from 'supertest'

import { RegisterRoutes } from '../routes'

// Keep Jest away from Credo's ESM build: this test only exercises tsoa's generated body validation of POST /dids/write.
jest.mock('@tsoa/runtime', () => ({
  ...jest.requireActual('@tsoa/runtime'),
  fetchMiddlewares: jest.fn(() => []),
}))
jest.mock('../../utils/kms/backend', () => ({
  ASKAR_KMS_BACKEND: 'askar',
  NODE_KMS_BACKEND: 'node',
  selectKmsBackendForCreate: jest.fn(() => ({ name: 'askar' })),
}))
jest.mock('../../authentication', () => ({
  expressAuthentication: jest.fn(async () => true),
}))
jest.mock('../../utils/tsyringeTsoaIocContainer', () => ({
  iocContainer: {
    get: jest.fn(() => {
      class MockController {
        public async writeDid(_request: unknown, body: unknown) {
          return body
        }
      }
      return new MockController()
    }),
  },
}))
jest.mock('../../controllers/x509/x509.Controller', () => ({ X509Controller: class {} }))
jest.mock('../../controllers/polygon/PolygonController', () => ({ Polygon: class {} }))
jest.mock('../../controllers/openid4vc/verifier-sessions/verification-sessions.Controller', () => ({
  VerificationSessionsController: class {},
}))
jest.mock('../../controllers/openid4vc/issuers/issuer.Controller', () => ({ IssuerController: class {} }))
jest.mock('../../controllers/openid4vc/issuance-sessions/issuance-sessions.Controller', () => ({
  IssuanceSessionsController: class {},
}))
jest.mock('../../controllers/openid4vc/holder/holder.Controller', () => ({
  HolderController: class {
    public async requestCredential() {}
  },
}))
jest.mock('../../controllers/multi-tenancy/MultiTenancyController', () => ({ MultiTenancyController: class {} }))
jest.mock('../../controllers/didcomm/question-answer/QuestionAnswerController', () => ({
  QuestionAnswerController: class {},
}))
jest.mock('../../controllers/didcomm/outofband/OutOfBandController', () => ({ OutOfBandController: class {} }))
jest.mock('../../controllers/didcomm/connections/ConnectionController', () => ({ ConnectionController: class {} }))
jest.mock('../../controllers/did/DidController', () => ({
  DidController: class {
    public async writeDid() {}
  },
}))
jest.mock('../../controllers/auth/AuthController', () => ({ AuthController: class {} }))
jest.mock('../../controllers/agent/AgentController', () => ({ AgentController: class {} }))
jest.mock('../../controllers/anoncreds/schema/SchemaController', () => ({ SchemaController: class {} }))
jest.mock('../../controllers/anoncreds/cred-def/CredentialDefinitionController', () => ({
  CredentialDefinitionController: class {},
}))
jest.mock('../../controllers/didcomm/credentials/CredentialController', () => ({ CredentialController: class {} }))
jest.mock('../../controllers/didcomm/proofs/ProofController', () => ({ ProofController: class {} }))
jest.mock('../../controllers/openid4vc/verifiers/verifier.Controller', () => ({ VerifierController: class {} }))

async function postDid(body: object) {
  const app = express()
  app.use(express.json())
  RegisterRoutes(app)
  return request(app).post('/dids/write').send(body)
}

describe('POST /dids/write keyType validation', () => {
  // The PQC preview flag is checked by the controller; tsoa only has to let the values through.
  it.each(['ml-dsa-44', 'ml-dsa-65', 'ml-dsa-87'])('accepts the ML-DSA key type %s', async (keyType) => {
    const response = await postDid({ method: 'key', keyType })
    expect(response.status).toBe(200)
    expect(response.body.keyType).toBe(keyType)
  })

  it('still accepts the classical key types', async () => {
    const response = await postDid({ method: 'key', keyType: 'ed25519' })
    expect(response.status).toBe(200)
  })

  it('rejects an unknown key type', async () => {
    const response = await postDid({ method: 'key', keyType: 'ml-dsa-99' })
    expect(response.status).toBe(400)
  })
})
