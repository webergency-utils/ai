/**
 * Fuzz target: 2026 realtime helpers, tool-argument JSON parsing,
 * FinOps calculateSpend / analyzeCacheEfficiency invariants, and CacheAwareCompactor.
 * Throws on invariant breaches rather than swallowing bugs.
 */
let ai;
let realtime;

const MODELS = [
    { provider : 'gemini', model : 'gemini-4-carbon' },
    { provider : 'openai', model : 'gpt-6.2-sol' },
    { provider : 'anthropic', model : 'claude-haiku-5-5' }
];
const DATES = [ new Date( '2026-12-22T00:00:00Z' ), new Date( '2027-02-01T00:00:00Z' ) ];
const TIERS = [ undefined, [ 'batch' ], [ 'priority' ], [ 'unknown_tier' ] ];

module.exports.fuzz = async function( data )
{
    if( !ai )
    {
        ai = await import( './dist/index.js' );
        realtime = await import( './dist/realtime/index.js' );
    }

    if( !data || data.length < 4 )
    {
        return;
    }

    const str = data.toString( 'utf8' );

    // 1. Realtime helpers must never throw on arbitrary payloads
    realtime.safeParseJson( str );
    realtime.extractMessageData( str );
    realtime.extractMessageData( { data : new Uint8Array( data ) } );
    realtime.extractMessageData( { data : data.buffer.slice( data.byteOffset, data.byteOffset + data.byteLength ) } );
    realtime.extractErrorMessage( str );
    realtime.extractErrorMessage( { error : str } );

    // 2. Tool-argument parser must return an object or throw AIError/ProviderError
    try
    {
        const parsed = ai.parseToolArguments( 'openai', 'fuzz_fn', str );

        if( parsed === null || typeof parsed !== 'object' || Array.isArray( parsed ) )
        {
            throw new Error( 'parseToolArguments returned a non-object value' );
        }
    }
    catch( err )
    {
        if( err?.name !== 'ProviderError' && err?.name !== 'AIError' )
        {
            throw err;
        }
    }

    // 3. FinOps calculateSpend + analyzeCacheEfficiency invariants
    const picked = MODELS[ data[0] % MODELS.length ];
    const modelName = ( data[1] & 1 ) === 1 ? picked.model : str.slice( 0, 20 );
    const provider = picked.provider;
    const now = DATES[ data[1] & 1 ];
    const serviceTier = TIERS[ ( data[1] >> 1 ) % TIERS.length ];
    const promptTokens = Math.abs( data.readInt32LE( 0 ) % 400_000 );
    const completionTokens = Math.abs( ( data.length >= 8 ? data.readInt32LE( 4 ) : 100 ) % 50_000 );
    const cachedRead = promptTokens > 0 ? Math.abs( data[2] * 100 ) % ( promptTokens + 1 ) : 0;

    const detail = ai.calculateSpend(
        modelName,
        {
            promptTokens,
            completionTokens,
            totalTokens                      : promptTokens + completionTokens,
            cachedPromptReadTokens           : cachedRead,
            promptTokensInclusiveOfCacheRead : true
        },
        undefined,
        { provider, now, serviceTier }
    );

    if( !Number.isFinite( detail.totalCost ) || detail.totalCost < 0 )
    {
        throw new Error( `Invalid totalCost from calculateSpend: ${String( detail.totalCost )}` );
    }

    const report = ai.analyzeCacheEfficiency( [ detail ], { now } );

    if( !Number.isFinite( report.overallCacheHitRate ) || report.overallCacheHitRate < 0 || report.overallCacheHitRate > 1 )
    {
        throw new Error( `Invalid overallCacheHitRate: ${String( report.overallCacheHitRate )}` );
    }

    if( !Number.isFinite( report.netCacheSavingsUSD ) )
    {
        throw new Error( `Invalid netCacheSavingsUSD: ${String( report.netCacheSavingsUSD )}` );
    }

    // 4. CacheAwareCompactor must never orphan tool messages
    const messages = [
        { role : 'system', content : 'You are helpful.' },
        { role : 'user', content : str.slice( 0, 120 ) },
        {
            role      : 'assistant',
            content   : '',
            toolCalls : [ { id : 'tc_1', name : 'lookup', arguments : { q : str.slice( 0, 20 ) } } ]
        },
        { role : 'tool', toolCallId : 'tc_1', name : 'lookup', content : str.slice( 0, 200 ) },
        { role : 'assistant', content : 'intermediate' },
        { role : 'user', content : 'follow up ' + str.slice( 0, 40 ) },
        { role : 'assistant', content : 'final ' + str.slice( 0, 40 ) }
    ];
    const compactor = ai.createCacheAwareCompactor( {
        maxTokens           : Math.max( 20, ( data[3] % 120 ) + 20 ),
        preservePrefixCount : 1,
        preserveRecentCount : ( data[2] % 4 ) + 1
    } );
    const compacted = await compactor.compact( messages, { provider, model : picked.model } );

    for( let i = 0; i < compacted.messages.length; i++ )
    {
        if( compacted.messages[ i ].role === 'tool' )
        {
            let j = i - 1;

            while( j >= 0 && compacted.messages[ j ].role === 'tool' )
            {
                j -= 1;
            }

            if( j < 0 || compacted.messages[ j ].role !== 'assistant' || !compacted.messages[ j ].toolCalls?.length )
            {
                throw new Error( `CacheAwareCompactor produced orphaned tool message at index ${i}` );
            }
        }
    }
};
