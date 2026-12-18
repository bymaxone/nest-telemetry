/**
 * @fileoverview The capture mode the library writes for the OpenAI instrumentation: off unless the
 * host's own option turns it on, and not settable by an override.
 * @layer sdk
 */
import { buildInstrumentationConfig, planSignals } from './assembly'
import { readTelemetryEnvironment } from './environment'

const OPENAI = '@opentelemetry/instrumentation-openai'
let signals: ReturnType<typeof planSignals>

describe('the OpenAI capture mode', () => {
  beforeAll(() => {
    signals = planSignals(readTelemetryEnvironment({}))
  })

  it.each([
    ['nothing', {}, 'no_content'],
    ['false', { captureMessageContent: false }, 'no_content'],
    ['true', { captureMessageContent: true }, 'span_only']
  ])(
    'is the one the library option names when the host passes %s',
    (_case, instrumentations, mode) => {
      // Scenario: message content on spans is the host's call, and the mode is written explicitly.
      const config = buildInstrumentationConfig({ instrumentations }, signals)
      expect(config[OPENAI]).toEqual({ captureContent: mode })
    }
  )

  it('is not set by an override of the OpenAI entry', () => {
    // Scenario: the library option decides; an override that asks for span_only is replaced.
    const config = buildInstrumentationConfig(
      { instrumentations: { overrides: { [OPENAI]: { captureContent: 'span_only' } } } },
      signals
    )
    expect(config[OPENAI]).toEqual({ captureContent: 'no_content' })
  })
})
