import type { LanguageModel } from '../core/protocol.js';
import type { ChatMessage, MessageAttachment } from '../core/types.js';

export const PRICING_CLIFF_TOKENS =
    {
        anthropicHaiku : 100_000,
        geminiPro      : 200_000,
        openaiGpt6     : 272_000
    } as const;

const CLIFF_TRIGGER_RATIO = 0.9;
const DEFAULT_TARGET_RATIO = 0.7;
const DEFAULT_PRESERVE_PREFIX = 1;
const DEFAULT_PRESERVE_RECENT = 4;
const PER_MESSAGE_OVERHEAD = 4;
const DEFAULT_ATTACHMENT_TOKENS = 256;
const DEFAULT_MAX_SNIPPET_CHARS = 120;
const SUMMARIZER_SYSTEM_PROMPT = 'Summarize the earlier conversation messages concisely, preserving key facts, decisions, tool outputs, and constraints.';

export type CompactionContext =
    {
        provider? : string
        model?    : string
        signal?   : AbortSignal
    };

export type CompactionResult =
    {
        compacted             : boolean
        messages              : ChatMessage[]
        estimatedTokensBefore : number
        estimatedTokensAfter  : number
        preservedPrefixCount  : number
    };

export interface ContextCompactor
{
    compact( messages: ChatMessage[], context?: CompactionContext ): Promise<CompactionResult>
}

export type CompactionSummarizerFn = ( dropped: ChatMessage[], signal?: AbortSignal ) => Promise<string> | string;

export interface CacheAwareCompactorOptions
{
    maxTokens?           : number
    targetTokens?        : number
    respectPricingCliff? : boolean
    preservePrefixCount? : number
    preserveRecentCount? : number
    summarizer?          : CompactionSummarizerFn | LanguageModel
    tokenEstimator?      : ( messages: ChatMessage[] ) => number
}

export function resolvePricingCliff( provider: string, model: string ): number | undefined
{
    const normalizedProvider = provider.toLowerCase();

    if( normalizedProvider === 'anthropic' && /haiku-5/i.test( model ) )
    {
        return PRICING_CLIFF_TOKENS.anthropicHaiku;
    }

    if( normalizedProvider === 'gemini' && /2\.5-pro/i.test( model ) )
    {
        return PRICING_CLIFF_TOKENS.geminiPro;
    }

    if( normalizedProvider === 'openai' && /^gpt-6/i.test( model ) )
    {
        return PRICING_CLIFF_TOKENS.openaiGpt6;
    }

    return undefined;
}

function estimateAttachmentTokens( attachment: MessageAttachment ): number
{
    if( attachment.data !== undefined )
    {
        const byteLen = typeof attachment.data === 'string'
            ? attachment.data.length
            : attachment.data.byteLength;

        return Math.max( DEFAULT_ATTACHMENT_TOKENS, Math.ceil( byteLen / 4 ) );
    }

    return DEFAULT_ATTACHMENT_TOKENS;
}

export function estimateMessageTokens( messages: ChatMessage[] ): number
{
    let total = 0;

    for( const message of messages )
    {
        total += PER_MESSAGE_OVERHEAD;
        total += Math.ceil( message.content.length / 4 );

        if( message.reasoningContent )
        {
            total += Math.ceil( message.reasoningContent.length / 4 );
        }

        if( message.toolCalls && message.toolCalls.length > 0 )
        {
            total += Math.ceil( JSON.stringify( message.toolCalls ).length / 4 );
        }

        if( message.attachments && message.attachments.length > 0 )
        {
            for( const attachment of message.attachments )
            {
                total += estimateAttachmentTokens( attachment );
            }
        }
    }

    return total;
}

function isLanguageModel( value: unknown ): value is LanguageModel
{
    return typeof value === 'object'
        && value !== null
        && 'generate' in value
        && typeof ( value as { generate : unknown } ).generate === 'function';
}

function findSafeRecentStart( messages: ChatMessage[], prefixEnd: number, desiredStart: number ): number
{
    let start = Math.max( prefixEnd, Math.min( desiredStart, messages.length ) );

    while( start > prefixEnd && messages[ start ]?.role === 'tool' )
    {
        start--;
    }

    return start;
}

function formatTranscript( messages: ChatMessage[] ): string
{
    const lines: string[] = [];

    for( const msg of messages )
    {
        const label = msg.name ? `${msg.role}(${msg.name})` : msg.role;
        const body = msg.content.trim();

        if( body.length > 0 )
        {
            lines.push( `${label}: ${body}` );
        }
        else if( msg.toolCalls && msg.toolCalls.length > 0 )
        {
            const names = msg.toolCalls.map( ( tc ) => {return tc.name;} ).join( ', ' );

            lines.push( `${label}: [tool_calls: ${names}]` );
        }
    }

    return lines.join( '\n' );
}

function buildExtractiveSummary( dropped: ChatMessage[], maxTotalChars: number ): string
{
    const lines: string[] = [];
    let usedChars = 0;

    for( const msg of dropped )
    {
        const raw = msg.content.replace( /\s+/g, ' ' ).trim();
        const label = msg.name ? `${msg.role}(${msg.name})` : msg.role;
        let line: string | undefined;

        if( raw.length > 0 )
        {
            const snippet = raw.length > DEFAULT_MAX_SNIPPET_CHARS
                ? `${raw.slice( 0, DEFAULT_MAX_SNIPPET_CHARS )}...`
                : raw;

            line = `- ${label}: ${snippet}`;
        }
        else if( msg.toolCalls && msg.toolCalls.length > 0 )
        {
            const names = msg.toolCalls.map( ( tc ) => {return tc.name;} ).join( ', ' );

            line = `- ${label}: [tool_calls: ${names}]`;
        }

        if( !line ){continue;}

        if( lines.length > 0 && usedChars + line.length + 1 > maxTotalChars )
        {
            lines.push( `- ... (${dropped.length - lines.length} more message(s) omitted)` );
            break;
        }

        lines.push( line );
        usedChars += line.length + 1;
    }

    return lines.length > 0
        ? lines.join( '\n' )
        : `${dropped.length} earlier message(s) omitted.`;
}

export class CacheAwareCompactor implements ContextCompactor
{
    readonly #maxTokens?          : number;
    readonly #targetTokens?       : number;
    readonly #respectPricingCliff : boolean;
    readonly #preservePrefixCount : number;
    readonly #preserveRecentCount : number;
    readonly #summarizer?         : CompactionSummarizerFn | LanguageModel;
    readonly #tokenEstimator      : ( messages: ChatMessage[] ) => number;

    constructor( options: CacheAwareCompactorOptions = {} )
    {
        this.#maxTokens = options.maxTokens;
        this.#targetTokens = options.targetTokens;
        this.#respectPricingCliff = options.respectPricingCliff ?? true;
        this.#preservePrefixCount = Math.max( 0, options.preservePrefixCount ?? DEFAULT_PRESERVE_PREFIX );
        this.#preserveRecentCount = Math.max( 0, options.preserveRecentCount ?? DEFAULT_PRESERVE_RECENT );
        this.#summarizer = options.summarizer;
        this.#tokenEstimator = options.tokenEstimator ?? estimateMessageTokens;
    }

    public async compact( messages: ChatMessage[], context?: CompactionContext ): Promise<CompactionResult>
    {
        const estimatedTokensBefore = this.#tokenEstimator( messages );
        const preservedPrefixCount = Math.min( this.#preservePrefixCount, messages.length );
        const triggerLimit = this.#resolveTriggerLimit( context );

        if( triggerLimit === undefined || estimatedTokensBefore <= triggerLimit )
        {
            return {
                compacted            : false,
                messages,
                estimatedTokensBefore,
                estimatedTokensAfter : estimatedTokensBefore,
                preservedPrefixCount
            };
        }

        const prefixEnd = preservedPrefixCount;
        const desiredRecentStart = Math.max( prefixEnd, messages.length - this.#preserveRecentCount );
        const recentStart = findSafeRecentStart( messages, prefixEnd, desiredRecentStart );
        const prefix = messages.slice( 0, prefixEnd );
        const middle = messages.slice( prefixEnd, recentStart );
        const recent = messages.slice( recentStart );

        if( middle.length === 0 )
        {
            return {
                compacted            : false,
                messages,
                estimatedTokensBefore,
                estimatedTokensAfter : estimatedTokensBefore,
                preservedPrefixCount
            };
        }

        const targetTokens = this.#targetTokens ?? Math.floor( triggerLimit * DEFAULT_TARGET_RATIO );
        const retainedTokens = this.#tokenEstimator( prefix ) + this.#tokenEstimator( recent );
        const maxSummaryChars = Math.max( 120, ( targetTokens - retainedTokens ) * 4 );
        const summaryText = await this.#summarize( middle, maxSummaryChars, context?.signal );
        const summaryMessage: ChatMessage =
            {
                role    : 'user',
                content : `[Compacted conversation summary]\n${summaryText.trim()}`
            };

        const compactedMessages = [ ...prefix, summaryMessage, ...recent ];
        const estimatedTokensAfter = this.#tokenEstimator( compactedMessages );

        return {
            compacted            : true,
            messages             : compactedMessages,
            estimatedTokensBefore,
            estimatedTokensAfter,
            preservedPrefixCount : prefix.length
        };
    }

    #resolveTriggerLimit( context?: CompactionContext ): number | undefined
    {
        const cliff = this.#respectPricingCliff && context?.provider && context?.model
            ? resolvePricingCliff( context.provider, context.model )
            : undefined;
        const cliffTrigger = cliff !== undefined ? Math.floor( cliff * CLIFF_TRIGGER_RATIO ) : undefined;

        if( this.#maxTokens !== undefined && cliffTrigger !== undefined )
        {
            return Math.min( this.#maxTokens, cliffTrigger );
        }

        return this.#maxTokens ?? cliffTrigger;
    }

    async #summarize( dropped: ChatMessage[], maxSummaryChars: number, signal?: AbortSignal ): Promise<string>
    {
        if( typeof this.#summarizer === 'function' )
        {
            return await this.#summarizer( dropped, signal );
        }

        if( isLanguageModel( this.#summarizer ) )
        {
            const response = await this.#summarizer.generate(
                {
                    messages     : [ { role : 'user', content : formatTranscript( dropped ) } ],
                    systemPrompt : SUMMARIZER_SYSTEM_PROMPT,
                    signal
                } );

            return response.content;
        }

        return buildExtractiveSummary( dropped, maxSummaryChars );
    }
}

export function createCacheAwareCompactor( options?: CacheAwareCompactorOptions ): CacheAwareCompactor
{
    return new CacheAwareCompactor( options );
}
