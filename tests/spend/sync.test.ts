import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { 
    OpenRouterPricingSource, 
    LiteLLMPricingSource, 
    CustomHttpPricingSource, 
    PricingSyncService, 
    PricingRegistry 
} from '../../src/spend/index.js';

describe( 'Pricing Sync & Scraping Sources', () => 
{
    const originalFetch = globalThis.fetch;

    beforeEach( () => 
    {
        vi.useFakeTimers();
    } );

    afterEach( () => 
    {
        globalThis.fetch = originalFetch;
        vi.restoreAllMocks();
    } );

    it( 'should parse OpenRouter models catalog and normalize to per-million pricing', async() => 
    {
        const mockResponse = {
            data : [
                {
                    id      : 'openai/gpt-4o',
                    pricing : {
                        prompt     : '0.0000025',
                        completion : '0.00001'
                    }
                },
                {
                    id      : 'anthropic/claude-3-5-sonnet',
                    pricing : {
                        prompt     : '0.000003',
                        completion : '0.000015'
                    }
                }
            ]
        };

        globalThis.fetch = vi.fn().mockResolvedValue( {
            ok   : true,
            json : async() => mockResponse
        } as unknown as Response );

        const source = new OpenRouterPricingSource( { apiKey : 'test-key' } );
        const pricing = await source.fetchPricing();

        expect( source.name ).toBe( 'openrouter' );
        expect( globalThis.fetch ).toHaveBeenCalledWith(
            'https://openrouter.ai/api/v1/models',
            expect.objectContaining( {
                method  : 'GET',
                headers : expect.objectContaining( {
                    'Authorization' : 'Bearer test-key'
                } )
            } )
        );

        // Canonical ID
        expect( pricing[ 'openai/gpt-4o' ] ).toEqual( {
            inputPerMillion  : 2.5,
            outputPerMillion : 10
        } );

        // Short ID alias
        expect( pricing[ 'gpt-4o' ] ).toEqual( {
            inputPerMillion  : 2.5,
            outputPerMillion : 10
        } );

        expect( pricing[ 'claude-3-5-sonnet' ] ).toEqual( {
            inputPerMillion  : 3,
            outputPerMillion : 15
        } );
    } );

    it( 'should throw on non-200 OpenRouter response', async() => 
    {
        globalThis.fetch = vi.fn().mockResolvedValue( {
            ok         : false,
            status     : 401,
            statusText : 'Unauthorized'
        } as unknown as Response );

        const source = new OpenRouterPricingSource();

        await expect( source.fetchPricing() ).rejects.toThrow( 'Failed to fetch OpenRouter models: 401 Unauthorized' );
    } );

    it( 'should parse LiteLLM community JSON price catalog', async() => 
    {
        const mockCatalog = {
            'gpt-4o' : {
                input_cost_per_token            : 0.0000025,
                output_cost_per_token           : 0.00001,
                cache_read_input_token_cost     : 0.00000125,
                output_cost_per_reasoning_token : 0.00002
            }
        };

        globalThis.fetch = vi.fn().mockResolvedValue( {
            ok   : true,
            json : async() => mockCatalog
        } as unknown as Response );

        const source = new LiteLLMPricingSource();
        const pricing = await source.fetchPricing();

        expect( source.name ).toBe( 'litellm' );
        expect( pricing[ 'gpt-4o' ] ).toEqual( {
            inputPerMillion     : 2.5,
            outputPerMillion    : 10,
            cacheReadPerMillion : 1.25,
            reasoningPerMillion : 20
        } );
    } );

    it( 'should support CustomHttpPricingSource with transform function', async() => 
    {
        const mockCustom = {
            items : [
                { name : 'my-llm', inCost : 1.2, outCost : 3.4 }
            ]
        };

        globalThis.fetch = vi.fn().mockResolvedValue( {
            ok   : true,
            json : async() => mockCustom
        } as unknown as Response );

        const source = new CustomHttpPricingSource( {
            url       : 'https://internal-billing.corp/pricing',
            transform : ( raw: unknown ) => 
            {
                const data = raw as { items: Array<{ name: string, inCost: number, outCost: number }> };
                const map: Record<string, { inputPerMillion: number, outputPerMillion: number }> = {};

                for( const item of data.items )
                {
                    map[ item.name ] = {
                        inputPerMillion  : item.inCost,
                        outputPerMillion : item.outCost
                    };
                }

                return map;
            }
        } );

        const pricing = await source.fetchPricing();

        expect( pricing[ 'my-llm' ] ).toEqual( {
            inputPerMillion  : 1.2,
            outputPerMillion : 3.4
        } );
    } );

    it( 'should synchronize pricing into registry and trigger change events', async() => 
    {
        const registry = new PricingRegistry();
        const events: string[] = [];

        registry.on( 'change', ( e ) => 
        {
            events.push( e.model );
        } );

        const mockSource = {
            name         : 'mock',
            fetchPricing : vi.fn().mockResolvedValue( {
                'new-model' : { inputPerMillion : 5, outputPerMillion : 10 }
            } )
        };

        const syncService = new PricingSyncService( {
            registry,
            source : mockSource
        } );

        await syncService.sync();

        expect( registry.get( 'new-model' ) ).toEqual( { inputPerMillion : 5, outputPerMillion : 10 } );
        expect( events ).toContain( 'new-model' );
    } );

    it( 'should run periodic auto-sync and cleanly stop', async() => 
    {
        let syncCount = 0;
        const registry = new PricingRegistry();

        const mockSource = {
            name         : 'mock',
            fetchPricing : vi.fn().mockImplementation( async() => 
            {
                syncCount++;

                return {
                    'synced-model' : { inputPerMillion : syncCount, outputPerMillion : syncCount * 2 }
                };
            } )
        };

        const syncService = new PricingSyncService( {
            registry,
            source     : mockSource,
            intervalMs : 10_000
        } );

        syncService.startAutoSync();

        expect( syncCount ).toBe( 0 );

        // Advance 10s
        await vi.advanceTimersByTimeAsync( 10_000 );
        expect( syncCount ).toBe( 1 );

        // Advance 20s
        await vi.advanceTimersByTimeAsync( 20_000 );
        expect( syncCount ).toBe( 3 );

        syncService.stopAutoSync();

        // Advance further
        await vi.advanceTimersByTimeAsync( 20_000 );
        expect( syncCount ).toBe( 3 );
    } );

    it( 'should catch sync errors and report to onError without throwing', async() => 
    {
        let errorReported: unknown;
        const registry = new PricingRegistry();

        const mockSource = {
            name         : 'mock-fail',
            fetchPricing : vi.fn().mockRejectedValue( new Error( 'Network outage' ) )
        };

        const syncService = new PricingSyncService( {
            registry,
            source  : mockSource,
            onError : ( err ) => 
            {
                errorReported = err;
            }
        } );

        await syncService.sync();

        expect( errorReported ).toBeDefined();
        expect( ( errorReported as Error ).message ).toBe( 'Network outage' );
    } );

    it( 'should map OpenRouter provider prefixes to canonical keys and parse cache/reasoning rates (Bug 3)', async() =>
    {
        const mockResponse = {
            data : [
                {
                    id      : 'google/gemini-3.8-flash',
                    pricing : {
                        prompt             : '0.0000012',
                        completion         : '0.000006',
                        input_cache_read   : '0.00000012',
                        input_cache_write  : '0.0000015',
                        internal_reasoning : '0.000006'
                    }
                },
                {
                    id      : 'mistralai/mistral-large-4-0',
                    pricing : {
                        prompt     : '0.0000005',
                        completion : '0.0000015'
                    }
                }
            ]
        };

        globalThis.fetch = vi.fn().mockResolvedValue( {
            ok   : true,
            json : async() => mockResponse
        } as unknown as Response );

        const registry = new PricingRegistry();
        const syncService = new PricingSyncService( {
            registry,
            source : new OpenRouterPricingSource()
        } );

        await syncService.sync();

        const gemini = registry.resolve( { provider : 'gemini', model : 'gemini-3.8-flash' } );
        const mistral = registry.resolve( { provider : 'mistral', model : 'mistral-large-4-0' } );

        expect( gemini.status ).toBe( 'priced' );
        expect( mistral.status ).toBe( 'priced' );

        if( gemini.status === 'priced' )
        {
            expect( gemini.pricing.inputPerMillion ).toBeCloseTo( 1.2, 6 );
            expect( gemini.pricing.outputPerMillion ).toBeCloseTo( 6, 6 );
            expect( gemini.pricing.cacheReadPerMillion ).toBeCloseTo( 0.12, 6 );
            expect( gemini.pricing.cacheWritePerMillion ).toBeCloseTo( 1.5, 6 );
            expect( gemini.pricing.reasoningPerMillion ).toBeCloseTo( 6, 6 );
        }

        if( mistral.status === 'priced' )
        {
            expect( mistral.pricing.inputPerMillion ).toBeCloseTo( 0.5, 6 );
        }
    } );

    it( 'should map LiteLLM prefixes, 1h cache write rates, and 200K/272K tiers (Bug 3)', async() =>
    {
        const mockCatalog = {
            'vertex_ai/gemini-4-carbon' : {
                input_cost_per_token                      : 0.000003,
                output_cost_per_token                     : 0.000015,
                cache_creation_input_token_cost           : 0.00000375,
                cache_creation_input_token_cost_above_1hr : 0.000006,
                input_cost_per_token_above_200k_tokens    : 0.000006,
                output_cost_per_token_above_200k_tokens   : 0.0000225
            },
            'openai/gpt-6.3-astra' : {
                input_cost_per_token                    : 0.000007,
                output_cost_per_token                   : 0.000035,
                input_cost_per_token_above_272k_tokens  : 0.000014,
                output_cost_per_token_above_272k_tokens : 0.000055
            }
        };

        globalThis.fetch = vi.fn().mockResolvedValue( {
            ok   : true,
            json : async() => mockCatalog
        } as unknown as Response );

        const registry = new PricingRegistry();
        const syncService = new PricingSyncService( {
            registry,
            source : new LiteLLMPricingSource()
        } );

        await syncService.sync();

        const gemini = registry.resolve( { provider : 'gemini', model : 'gemini-4-carbon' } );
        const openai = registry.resolve( { provider : 'openai', model : 'gpt-6.3-astra' } );

        expect( gemini.status ).toBe( 'priced' );
        expect( openai.status ).toBe( 'priced' );

        if( gemini.status === 'priced' )
        {
            expect( gemini.pricing.inputPerMillion ).toBeCloseTo( 3, 6 );
            expect( gemini.pricing.cacheWritePerMillion ).toBeCloseTo( 3.75, 6 );
            expect( gemini.pricing.cacheWrite1hPerMillion ).toBeCloseTo( 6, 6 );
            expect( gemini.pricing.tiers ).toHaveLength( 2 );
            expect( gemini.pricing.tiers?.[ 0 ].upToPromptTokens ).toBe( 200_000 );
            expect( gemini.pricing.tiers?.[ 1 ].inputPerMillion ).toBeCloseTo( 6, 6 );
        }

        if( openai.status === 'priced' )
        {
            expect( openai.pricing.inputPerMillion ).toBeCloseTo( 7, 6 );
            expect( openai.pricing.tiers ).toHaveLength( 2 );
            expect( openai.pricing.tiers?.[ 0 ].upToPromptTokens ).toBe( 272_000 );
            expect( openai.pricing.tiers?.[ 1 ].inputPerMillion ).toBeCloseTo( 14, 6 );
            expect( openai.pricing.tiers?.[ 1 ].outputPerMillion ).toBeCloseTo( 55, 6 );
        }
    } );
} );
