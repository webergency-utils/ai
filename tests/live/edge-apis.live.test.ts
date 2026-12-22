import { describe, it, expect } from 'vitest';
import { createDecisionModel, createModel } from '../../src/providers/registry.js';
import { question } from '../../src/core/decision.js';
import { liveEnabled } from './gating.js';

const env = process.env;
const enabled = liveEnabled( env );

if( !enabled )
{
    describe.skip( 'live edge APIs (set AI_LIVE=1 to run)', () =>
    {
        it( 'is opt-in', () => undefined );
    } );
}
else
{
    describe( 'live edge APIs', () =>
    {
        const openAIKey = env.OPENAI_API_KEY;
        const geminiKey = env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY;

        it.skipIf( !openAIKey )( 'openai responses: generate, stream, and previousResponseId chaining', async () =>
        {
            const model = createModel( {
                provider : 'openai',
                model    : env.AI_LIVE_OPENAI_RESPONSES_MODEL ?? 'gpt-5-mini',
                api      : 'responses',
                apiKey   : openAIKey
            } );

            const first = await model.generate( {
                messages  : [ { role : 'user', content : 'Remember the word: cobalt. Reply with ok.' } ],
                maxTokens : 64
            } );

            expect( first.responseId ).toBeTruthy();

            const second = await model.generate( {
                messages           : [ { role : 'user', content : 'What word did I ask you to remember?' } ],
                previousResponseId : first.responseId,
                maxTokens          : 64
            } );

            expect( second.content.toLowerCase() ).toContain( 'cobalt' );

            const chunks: string[] = [];

            for await ( const chunk of model.stream( { messages : [ { role : 'user', content : 'Reply with pong.' } ], maxTokens : 32 } ) )
            {
                if( chunk.deltaContent )
                {
                    chunks.push( chunk.deltaContent );
                }
            }

            expect( chunks.join( '' ).trim().length ).toBeGreaterThan( 0 );
        } );

        it.skipIf( !geminiKey )( 'gemini interactions: generate, stream, and previousResponseId chaining', async () =>
        {
            const model = createModel( {
                provider : 'gemini',
                model    : env.AI_LIVE_GEMINI_INTERACTIONS_MODEL ?? 'gemini-3.8-flash',
                api      : 'interactions',
                apiKey   : geminiKey
            } );

            const first = await model.generate( {
                messages  : [ { role : 'user', content : 'Remember the word: saffron. Reply with ok.' } ],
                maxTokens : 64
            } );

            expect( first.responseId ).toBeTruthy();

            const second = await model.generate( {
                messages           : [ { role : 'user', content : 'What word did I ask you to remember?' } ],
                previousResponseId : first.responseId,
                maxTokens          : 64
            } );

            expect( second.content.toLowerCase() ).toContain( 'saffron' );

            const chunks: string[] = [];

            for await ( const chunk of model.stream( { messages : [ { role : 'user', content : 'Reply with pong.' } ], maxTokens : 32 } ) )
            {
                if( chunk.deltaContent )
                {
                    chunks.push( chunk.deltaContent );
                }
            }

            expect( chunks.join( '' ).trim().length ).toBeGreaterThan( 0 );
        } );

        it.skipIf( !geminiKey )( 'gemini decisions: yesNo, choice, and score', async () =>
        {
            const model = createDecisionModel( {
                provider : 'gemini-decision',
                model    : env.AI_LIVE_GEMINI_DECISION_MODEL ?? 'gemini-decision-1',
                apiKey   : geminiKey
            } );

            const res = await model.decide( {
                input     : 'Production checkout is returning HTTP 500 for every customer.',
                questions : {
                    urgent   : question.yesNo( { instructions : 'Does this require immediate incident response?' } ),
                    category : question.choice( { billing : 'Invoice issue', outage : 'Service down' }, { instructions : 'Classify the ticket.' } ),
                    severity : question.score( [ 'low', 'medium', 'high' ], { instructions : 'Rate the severity.' } )
                }
            } );

            expect( res.calibrated ).toBe( true );
            expect( res.answers.urgent.probability ).toBeGreaterThan( 0.5 );
            expect( res.answers.category.value ).toBe( 'outage' );
            expect( res.answers.severity.value ).toBeGreaterThan( 1 );
        } );

        it.skipIf( !geminiKey )( 'gemini 4: accepts promptCache mode off', async () =>
        {
            const model = createModel( {
                provider : 'gemini',
                model    : env.AI_LIVE_GEMINI_4_MODEL ?? 'gemini-4-hydrogen',
                apiKey   : geminiKey
            } );

            const res = await model.generate( {
                messages    : [ { role : 'user', content : 'Reply with the single word: pong' } ],
                promptCache : { mode : 'off' },
                maxTokens   : 64
            } );

            expect( res.content.trim().length ).toBeGreaterThan( 0 );
        } );
    } );
}
