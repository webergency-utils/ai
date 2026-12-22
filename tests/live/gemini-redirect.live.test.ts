/**
 * Live probe: request deprecated `gemini-3.5-flash` and surface the model Google actually served.
 * Opt-in only — `AI_LIVE=1 GEMINI_API_KEY=... npm run test:live`.
 */
import { describe, it, expect } from 'vitest';
import { createModel } from '../../src/providers/registry.js';
import { liveEnabled } from './gating.js';

const env = process.env;
const enabled = liveEnabled( env );
const apiKey = env.GEMINI_API_KEY;
const requested = 'gemini-3.5-flash';

if( !enabled || !apiKey )
{
    describe.skip( 'live: gemini-3.5-flash redirect probe (set AI_LIVE=1 and GEMINI_API_KEY)', () =>
    {
        it( 'is opt-in', () => undefined );
    } );
}
else
{
    describe( 'live: gemini-3.5-flash redirect probe', () =>
    {
        it( 'returns the served model id on the response', async () =>
        {
            const model = createModel( {
                provider   : 'gemini',
                model      : requested,
                apiKey,
                maxRetries : 0,
                timeoutMs  : 60_000
            } );

            const response = await model.generate( {
                messages : [ { role : 'user', content : 'Reply with exactly: ok' } ]
            } );

            const raw = response.raw as { modelVersion?: string } | undefined;
            const served = response.model ?? raw?.modelVersion;

            console.info( JSON.stringify( {
                requested,
                responseModel   : response.model,
                rawModelVersion : raw?.modelVersion,
                finishReason    : response.finishReason,
                usage           : response.usage
            }, null, 2 ) );

            expect( response.content.length ).toBeGreaterThan( 0 );
            expect( served, 'provider should report the served model id' ).toBeTruthy();
            expect( typeof served ).toBe( 'string' );

            // Google routes discontinued 3.5 Flash traffic to 3.6 Flash (may include a version suffix).
            expect( served!.toLowerCase() ).toMatch( /^gemini-3\.6-flash/ );
        } );
    } );
}
