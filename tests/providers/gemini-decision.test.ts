import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { 
    GeminiDecisionAdapter, 
    createGeminiDecisionModel, 
    GEMINI_DECISION_DEFAULT_MODEL 
} from '../../src/providers/gemini-decision.js';
import { question } from '../../src/core/decision.js';
import { InputLimitError, ProviderError } from '../../src/core/error.js';
import { jsonResponse } from '../helpers/http.js';

describe( 'GeminiDecisionAdapter', () => 
{
    const originalFetch = globalThis.fetch;

    beforeEach( () => 
    {
        vi.stubGlobal( 'fetch', vi.fn() );
    } );

    afterEach( () => 
    {
        globalThis.fetch = originalFetch;
        vi.restoreAllMocks();
    } );

    it( 'posts to :decide with x-goog-api-key and parses yesNo, choice, and score answers with usageMetadata', async () => 
    {
        const mockData = 
            {
                modelVersion : 'gemini-decision-1-001',
                answers      : {
                    urgent   : { type : 'yesNo', probability : 0.85 },
                    category : {
                        type          : 'choice',
                        choice        : 'billing',
                        confidence    : 0.9,
                        probabilities : { billing : 0.9, technical : 0.1 }
                    },
                    severity : {
                        type          : 'score',
                        score         : 1.7,
                        confidence    : 0.75,
                        probabilities : { '0' : 0.05, '1' : 0.2, '2' : 0.75 }
                    }
                },
                usageMetadata : {
                    promptTokenCount : 42,
                    totalTokenCount  : 42
                }
            };

        vi.mocked( fetch ).mockResolvedValueOnce( jsonResponse( mockData ) );

        const adapter = createGeminiDecisionModel( {
            provider : 'gemini',
            model    : GEMINI_DECISION_DEFAULT_MODEL,
            apiKey   : 'gemini-key'
        } );

        expect( adapter ).toBeInstanceOf( GeminiDecisionAdapter );

        const res = await adapter.decide( {
            input     : 'My invoice was charged twice!',
            questions : {
                urgent   : question.yesNo( { instructions : 'Is this urgent?' } ),
                category : question.choice( { billing : 'Payment issue', technical : 'Bug' }, { instructions : 'Route ticket' } ),
                severity : question.score( [ 'low', 'medium', 'high' ], { instructions : 'Severity' } )
            }
        } );

        expect( vi.mocked( fetch ) ).toHaveBeenCalledWith(
            'https://generativelanguage.googleapis.com/v1beta/models/gemini-decision-1:decide',
            expect.objectContaining( {
                method  : 'POST',
                headers : expect.objectContaining( {
                    'Content-Type'   : 'application/json',
                    'x-goog-api-key' : 'gemini-key'
                } )
            } )
        );

        expect( res.calibrated ).toBe( true );
        expect( res.model ).toBe( 'gemini-decision-1-001' );
        expect( res.usageMissing ).toBeUndefined();
        expect( res.usage ).toEqual( {
            promptTokens     : 42,
            completionTokens : 0,
            totalTokens      : 42,
            raw              : mockData.usageMetadata
        } );
        expect( res.answers.urgent ).toEqual( { type : 'yesNo', value : 0.85, probability : 0.85 } );
        expect( res.answers.category ).toEqual( {
            type          : 'choice',
            value         : 'billing',
            probabilities : { billing : 0.9, technical : 0.1 },
            confidence    : 0.9
        } );
        expect( res.answers.severity ).toEqual( {
            type          : 'score',
            value         : 1.7,
            probabilities : [ 0.05, 0.2, 0.75 ],
            confidence    : 0.75
        } );
    } );

    it( 'flags usageMissing when usageMetadata is absent and maps HTTP 413 to InputLimitError', async () => 
    {
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( {
                answers : { ok : { type : 'yesNo', probability : 0.2 } }
            } ) )
            .mockResolvedValueOnce( jsonResponse( { error : { message : 'too big' } }, { status : 413 } ) );

        const adapter = new GeminiDecisionAdapter( { apiKey : 'k' } );
        const res = await adapter.decide( {
            input     : 'text',
            questions : { ok : question.yesNo() }
        } );

        expect( res.usageMissing ).toBe( true );
        expect( res.usage ).toBeUndefined();

        await expect( adapter.decide( {
            input     : 'text',
            questions : { ok : question.yesNo() },
            retry     : false
        } ) ).rejects.toBeInstanceOf( InputLimitError );
    } );

    it( 'fails with 401 ProviderError when no API key is configured', async () => 
    {
        const prev = process.env.GEMINI_API_KEY;
        delete process.env.GEMINI_API_KEY;

        try
        {
            const adapter = new GeminiDecisionAdapter( {} );

            await expect( adapter.decide( {
                input     : 'text',
                questions : { ok : question.yesNo() }
            } ) ).rejects.toBeInstanceOf( ProviderError );
        }
        finally
        {
            if( prev !== undefined )
            {
                process.env.GEMINI_API_KEY = prev;
            }
        }
    } );

    it( 'rejects mismatched answer types and undeclared choice labels', async () => 
    {
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( {
                answers : { q : { type : 'score', probability : 0.5 } }
            } ) )
            .mockResolvedValueOnce( jsonResponse( {
                answers : {
                    q : {
                        type          : 'choice',
                        choice        : 'unknown',
                        confidence    : 0.9,
                        probabilities : { a : 0.9, b : 0.1 }
                    }
                }
            } ) );

        const adapter = new GeminiDecisionAdapter( { apiKey : 'k' } );

        await expect( adapter.decide( {
            input     : 'x',
            questions : { q : question.yesNo() }
        } ) ).rejects.toBeInstanceOf( ProviderError );

        await expect( adapter.decide( {
            input     : 'x',
            questions : { q : question.choice( [ 'a', 'b' ] ) }
        } ) ).rejects.toBeInstanceOf( ProviderError );
    } );
} );
