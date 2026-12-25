import { InvalidInputError } from '../core/error.js';
import type { EmbeddingProtocol } from '../core/embeddings.js';
import type { AgentHooks } from '../agent/hooks.js';
import { MemoryDocStore, type IDocumentStore } from '../storage/document.js';
import type { IVectorStore } from '../storage/vector.js';
import type 
{
    AgentMemoryOptions,
    DistillOptions,
    ListMemoriesFilter,
    MemoryEntry,
    MemoryHooksOptions,
    MemoryKind,
    RecallOptions,
    RecalledMemory,
    RememberInput
} from './types.js';

const DEFAULT_COLLECTION = 'agent_memories';
const DEFAULT_NAMESPACE = 'default';
const DEFAULT_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1_000;
const DISTILL_SYSTEM_PROMPT = 'Extract durable, reusable facts, user preferences, constraints, or solved lessons as a JSON array of objects: [{"content":"...","kind":"semantic|episodic|procedural","importance":0.0-1.0,"tags":["..."]}]. Return [] if nothing is worth remembering.';

function newId(): string
{
    if( typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' )
    {
        return `mem_${crypto.randomUUID()}`;
    }

    return `mem_${Date.now()}_${Math.random().toString( 36 ).slice( 2, 10 )}`;
}

function normalizeText( text: string ): string
{
    return text.trim().replace( /\s+/g, ' ' ).toLowerCase();
}

function hashText( text: string ): string
{
    const normalized = normalizeText( text );
    let hash = 2166136261;

    for( let i = 0; i < normalized.length; i++ )
    {
        hash ^= normalized.charCodeAt( i );
        hash = Math.imul( hash, 16777619 );
    }

    return ( hash >>> 0 ).toString( 16 ).padStart( 8, '0' );
}

function tokenize( text: string ): Set<string>
{
    const tokens = normalizeText( text ).split( /[^a-z0-9_]+/i ).filter( ( t ) => {return t.length >= 2;} );

    return new Set( tokens );
}

function lexicalSimilarity( queryTokens: Set<string>, content: string ): number
{
    if( queryTokens.size === 0 ){return 0;}

    const contentTokens = tokenize( content );

    if( contentTokens.size === 0 ){return 0;}

    let overlap = 0;

    for( const token of queryTokens )
    {
        if( contentTokens.has( token ) ){overlap += 1;}
    }

    return overlap / Math.sqrt( queryTokens.size * contentTokens.size );
}

function clamp01( value: number ): number
{
    return Math.max( 0, Math.min( 1, value ) );
}

function matchesTags( entryTags: string[], filterTags?: string[] ): boolean
{
    if( !filterTags || filterTags.length === 0 ){return true;}

    const tagSet = new Set( entryTags );

    return filterTags.every( ( t ) => {return tagSet.has( t );} );
}

export class AgentMemory
{
    readonly #store           : IDocumentStore;
    readonly #vectorStore?    : IVectorStore;
    readonly #embeddingModel? : EmbeddingProtocol;
    readonly #namespace       : string;
    readonly #collection      : string;
    readonly #halfLifeMs      : number;
    readonly #now             : () => number;

    constructor( options: AgentMemoryOptions = {} )
    {
        this.#store = options.store ?? new MemoryDocStore();
        this.#vectorStore = options.vectorStore;
        this.#embeddingModel = options.embeddingModel;
        this.#namespace = options.namespace ?? DEFAULT_NAMESPACE;
        this.#collection = options.collection ?? DEFAULT_COLLECTION;
        this.#halfLifeMs = Math.max( 1, options.halfLifeMs ?? DEFAULT_HALF_LIFE_MS );
        this.#now = options.now ?? ( () => Date.now() );
    }

    public async remember( input: RememberInput ): Promise<MemoryEntry>
    {
        const trimmed = input.content.trim();

        if( !trimmed )
        {
            throw new InvalidInputError( 'Memory content must be non-empty' );
        }

        const now = this.#now();
        const contentHash = hashText( trimmed );
        const kind: MemoryKind = input.kind ?? 'semantic';
        const tags = [ ...new Set( input.tags ?? [] ) ];
        const importance = clamp01( input.importance ?? 0.5 );
        const expiresAt = input.ttlMs !== undefined ? now + Math.max( 1, input.ttlMs ) : undefined;

        // Deduplicate by normalized content hash within namespace.
        const existingList = await this.#store.list<MemoryEntry>( this.#collection, {
            namespace : this.#namespace,
            contentHash
        } );
        const existing = existingList.find( ( e ) => {return normalizeText( e.content ) === normalizeText( trimmed );} );

        if( existing )
        {
            const updated: MemoryEntry = {
                ...existing,
                kind        : input.kind ?? existing.kind,
                tags        : [ ...new Set( [ ...existing.tags, ...tags ] ) ],
                importance  : Math.max( existing.importance, importance ),
                accessCount : existing.accessCount + 1,
                updatedAt   : now,
                expiresAt   : expiresAt ?? existing.expiresAt,
                ...( input.metadata !== undefined ? { metadata : { ...( existing.metadata ?? {} ), ...structuredClone( input.metadata ) } } : {} )
            };

            await this.#store.set( this.#collection, existing.id, updated as unknown as Record<string, unknown> );

            return updated;
        }

        const entry: MemoryEntry = {
            id          : newId(),
            namespace   : this.#namespace,
            kind,
            content     : trimmed,
            contentHash,
            tags,
            importance,
            accessCount : 0,
            createdAt   : now,
            updatedAt   : now,
            ...( expiresAt !== undefined ? { expiresAt } : {} ),
            ...( input.metadata !== undefined ? { metadata : structuredClone( input.metadata ) } : {} )
        };

        await this.#store.set( this.#collection, entry.id, entry as unknown as Record<string, unknown> );

        if( this.#vectorStore && this.#embeddingModel )
        {
            const embedded = await this.#embeddingModel.embed( trimmed );
            const values = embedded.vectors[ 0 ]!;

            await this.#vectorStore.upsert( [ {
                id       : entry.id,
                values,
                metadata : { namespace : this.#namespace, kind, tags },
                content  : trimmed
            } ] );
        }

        return entry;
    }

    public async recall( query: string, options: RecallOptions = {} ): Promise<RecalledMemory[]>
    {
        const limit = Math.max( 0, options.limit ?? 5 );

        if( limit === 0 ){return [];}

        const now = this.#now();
        const minScore = options.minScore ?? 0.05;
        const vectorScores = new Map<string, number>();

        if( this.#vectorStore && this.#embeddingModel )
        {
            const embedded = await this.#embeddingModel.embed( query );
            const queryVector = embedded.vectors[ 0 ]!;
            const matches = await this.#vectorStore.query( queryVector, {
                topK : Math.max( limit * 3, 20 )
            } );

            for( const match of matches )
            {
                vectorScores.set( match.id, Math.max( 0, match.score ) );
            }
        }

        const candidates = await this.list( {
            kind           : options.kind,
            tags           : options.tags,
            includeExpired : options.includeExpired
        } );
        const queryTokens = tokenize( query );
        const scored: RecalledMemory[] = [];

        for( const entry of candidates )
        {
            const similarity = vectorScores.has( entry.id )
                ? vectorScores.get( entry.id )!
                : lexicalSimilarity( queryTokens, entry.content );

            if( similarity <= 0 ){continue;}

            const ageMs = Math.max( 0, now - entry.updatedAt );
            const recency = Math.pow( 0.5, ageMs / this.#halfLifeMs );
            const score = similarity * ( 0.55 + ( 0.25 * recency ) + ( 0.20 * entry.importance ) );

            if( score >= minScore )
            {
                scored.push( { entry, score, similarity, recency } );
            }
        }

        scored.sort( ( a, b ) => {return b.score - a.score;} );

        return scored.slice( 0, limit );
    }

    public async get( id: string ): Promise<MemoryEntry | null>
    {
        return this.#store.get<MemoryEntry>( this.#collection, id );
    }

    public async list( filter: ListMemoriesFilter = {} ): Promise<MemoryEntry[]>
    {
        const now = this.#now();
        const all = await this.#store.list<MemoryEntry>( this.#collection, { namespace : this.#namespace } );

        return all.filter( ( entry ) =>
        {
            if( !filter.includeExpired && entry.expiresAt !== undefined && entry.expiresAt <= now ){return false;}

            if( filter.kind !== undefined && entry.kind !== filter.kind ){return false;}

            if( !matchesTags( entry.tags, filter.tags ) ){return false;}

            return true;
        } );
    }

    public async forget( id: string ): Promise<boolean>
    {
        const deleted = await this.#store.delete( this.#collection, id );

        if( deleted && this.#vectorStore )
        {
            await this.#vectorStore.delete( [ id ] );
        }

        return deleted;
    }

    public async pruneExpired(): Promise<number>
    {
        const now = this.#now();
        const all = await this.#store.list<MemoryEntry>( this.#collection, { namespace : this.#namespace } );
        let removed = 0;

        for( const entry of all )
        {
            if( entry.expiresAt !== undefined && entry.expiresAt <= now )
            {
                await this.forget( entry.id );
                removed += 1;
            }
        }

        return removed;
    }

    public async clear(): Promise<void>
    {
        const all = await this.#store.list<MemoryEntry>( this.#collection, { namespace : this.#namespace } );

        for( const entry of all )
        {
            await this.forget( entry.id );
        }
    }

    public async distill(
        messages: readonly { role : string, content : string }[],
        options: DistillOptions = {}
    ): Promise<MemoryEntry[]>
    {
        if( messages.length === 0 ){return [];}

        let extracted: RememberInput[] = [];

        if( options.extractor )
        {
            extracted = await options.extractor( messages );
        }
        else if( options.model )
        {
            const transcript = messages.map( ( m ) => {return `${m.role}: ${m.content}`;} ).join( '\n' );
            const resp = await options.model.generate( {
                systemPrompt : DISTILL_SYSTEM_PROMPT,
                messages     : [ { role : 'user', content : transcript } ]
            } );

            try
            {
                const parsed = JSON.parse( resp.content ) as unknown;

                if( Array.isArray( parsed ) )
                {
                    extracted = parsed
                        .filter( ( item ): item is RememberInput =>
                        {
                            return typeof item === 'object'
                                && item !== null
                                && typeof ( item as { content? : unknown } ).content === 'string';
                        } );
                }
            }
            catch
            {
                extracted = [];
            }
        }

        const stored: MemoryEntry[] = [];

        for( const item of extracted )
        {
            if( !item.content.trim() ){continue;}

            stored.push( await this.remember( {
                ...item,
                kind : item.kind ?? options.kind,
                tags : [ ...( options.tags ?? [] ), ...( item.tags ?? [] ) ]
            } ) );
        }

        return stored;
    }

    public asHooks( options: MemoryHooksOptions = {} ): AgentHooks
    {
        const header = options.header ?? 'Relevant long-term memory:';

        return {
            beforeModelCall : async ( input ) =>
            {
                const lastUser = [ ...input.request.messages ].reverse().find( ( m ) => {return m.role === 'user';} );

                if( !lastUser || !lastUser.content.trim() ){return undefined;}

                const recalled = await this.recall( lastUser.content, {
                    limit    : options.recallLimit ?? 5,
                    minScore : options.minScore ?? 0.05,
                    kind     : options.kind,
                    tags     : options.tags
                } );

                if( recalled.length === 0 ){return undefined;}

                const lines = recalled.map( ( r ) => {return `- [${r.entry.kind}] ${r.entry.content}`;} );
                const block = `${header}\n${lines.join( '\n' )}`;

                return {
                    request : {
                        ...input.request,
                        systemPrompt : input.request.systemPrompt
                            ? `${input.request.systemPrompt}\n\n${block}`
                            : block
                    }
                };
            }
        };
    }
}
