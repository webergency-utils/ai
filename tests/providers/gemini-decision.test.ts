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

    it( 'posts to /v1beta/decisions with model, noul/choice/score criteria, and parses official usage', async () => 
    {
        const mockData = 
            {
                modelVersion : 'gemini-decision-1-001',
                answers      : {
                    urgent   : { type : 'noul', noul : 0.85, confidence : 0.85 },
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
                usage : {
                    total_input_tokens   : 42,
                    total_output_tokens  : 8,
                    total_cached_tokens  : 10,
                    total_thought_tokens : 4,
                    total_tokens         : 50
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
            input     : { message : 'My invoice was charged twice!' },
            questions : {
                urgent : question.yesNo( {
                    instructions : 'Is this urgent?',
                    yes          : 'Double charge or outage',
                    no           : 'General inquiry'
                } ),
                category : question.choice( { billing : 'Payment issue', technical : 'Bug' }, { instructions : 'Route ticket' } ),
                severity : question.score( [ 'low', 'medium', null ], { instructions : { rubric : 'Severity' } } )
            }
        } );

        expect( vi.mocked( fetch ) ).toHaveBeenCalledWith(
            'https://generativelanguage.googleapis.com/v1beta/decisions',
            expect.objectContaining( {
                method  : 'POST',
                headers : expect.objectContaining( {
                    'Content-Type'   : 'application/json',
                    'x-goog-api-key' : 'gemini-key'
                } )
            } )
        );

        const body = JSON.parse( ( vi.mocked( fetch ).mock.calls[0][1] as RequestInit ).body as string );

        expect( body.model ).toBe( 'gemini-decision-1' );
        expect( body.input ).toBe( '{"message":"My invoice was charged twice!"}' );
        expect( body.questions ).toEqual( {
            urgent : {
                type         : 'noul',
                instructions : 'Is this urgent?',
                criteria     : {
                    true_description  : 'Double charge or outage',
                    false_description : 'General inquiry'
                }
            },
            category : {
                type         : 'choice',
                instructions : 'Route ticket',
                criteria     : {
                    billing   : 'Payment issue',
                    technical : 'Bug'
                }
            },
            severity : {
                type         : 'score',
                instructions : '{"rubric":"Severity"}',
                criteria     : [ 'low', 'medium', '' ]
            }
        } );

        expect( res.calibrated ).toBe( true );
        expect( res.model ).toBe( 'gemini-decision-1-001' );
        expect( res.usageMissing ).toBeUndefined();
        expect( res.usage ).toEqual( {
            promptTokens                      : 42,
            completionTokens                  : 8,
            totalTokens                       : 50,
            reasoningTokens                   : 4,
            cachedPromptReadTokens            : 10,
            promptTokensInclusiveOfCacheRead  : true,
            promptTokensInclusiveOfCacheWrite : true,
            raw                               : mockData.usage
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

    it( 'supports legacy usageMetadata fallback, prompt_feedback.block_reason, usageMissing, and HTTP 413 InputLimitError', async () => 
    {
        vi.mocked( fetch )
            .mockResolvedValueOnce( jsonResponse( {
                answers : { ok : { type : 'noul', noul : 0.2 } }
            } ) )
            .mockResolvedValueOnce( jsonResponse( {
                answers       : { ok : { type : 'yesNo', probability : 0.7 } },
                usageMetadata : { promptTokenCount : 12, totalTokenCount : 12 }
            } ) )
            .mockResolvedValueOnce( jsonResponse( {
                answers         : {},
                prompt_feedback : { block_reason : 'SAFETY' }
            } ) )
            .mockResolvedValueOnce( jsonResponse( { error : { message : 'too big' } }, { status : 413 } ) );

        const adapter = new GeminiDecisionAdapter( { apiKey : 'k' } );
        const res = await adapter.decide( {
            input     : 'text',
            questions : { ok : question.yesNo() }
        } );

        expect( res.usageMissing ).toBe( true );
        expect( res.usage ).toBeUndefined();

        const legacy = await adapter.decide( {
            input     : 'text',
            questions : { ok : question.yesNo() }
        } );

        expect( legacy.usage ).toEqual( {
            promptTokens     : 12,
            completionTokens : 0,
            totalTokens      : 12,
            raw              : { promptTokenCount : 12, totalTokenCount : 12 }
        } );
        expect( legacy.answers.ok.probability ).toBe( 0.7 );

        await expect( adapter.decide( {
            input     : 'blocked text',
            questions : { ok : question.yesNo() }
        } ) ).rejects.toThrow( 'Decision request blocked: SAFETY' );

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
