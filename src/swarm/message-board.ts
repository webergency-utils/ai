import { AIError, CancelledError } from '../core/error.js';
import { MemoryDocStore, type IDocumentStore } from '../storage/document.js';
import type { BoardMessage, MessageBoardLike, MessageBoardOptions, PostMessageInput, ReadBoardOptions, WaitBoardOptions } from './types.js';

const DEFAULT_COLLECTION = 'swarm_messages';
const DEFAULT_BOARD_ID = 'default';
const DEFAULT_READ_LIMIT = 50;
const CAS_MAX_ATTEMPTS = 16;
const MENTION_RE = /@([a-z0-9][a-z0-9_-]*)/gi;

interface BoardMeta
{
    boardId : string
    headSeq : number
}

interface Waiter
{
    since        : number
    recipient?   : string
    mentionsOnly : boolean
    resolve      : ( messages: BoardMessage[] ) => void
    reject       : ( err: unknown ) => void
    cleanup      : () => void
}

export function parseMentions( text: string ): string[]
{
    const found = new Set<string>();
    const re = new RegExp( MENTION_RE.source, 'gi' );
    let match: RegExpExecArray | null;

    while( ( match = re.exec( text ) ) !== null )
    {
        const handle = match[ 1 ]?.toLowerCase();

        if( handle ){found.add( handle );}
    }

    return [ ...found ];
}

function messageDocId( boardId: string, seq: number ): string
{
    return `${boardId}:seq:${String( seq ).padStart( 12, '0' )}`;
}

function matchesRecipient( msg: BoardMessage, recipient?: string, mentionsOnly?: boolean ): boolean
{
    if( !recipient || !mentionsOnly ){return true;}

    const target = recipient.toLowerCase();

    return msg.mentions.includes( target ) || msg.mentions.includes( 'all' );
}

export class MessageBoard implements MessageBoardLike
{
    readonly #store      : IDocumentStore;
    readonly #boardId    : string;
    readonly #collection : string;
    readonly #metaCol    : string;
    readonly #now        : () => number;
    readonly #waiters    = new Set<Waiter>();

    constructor( options: MessageBoardOptions = {} )
    {
        this.#store = options.store ?? new MemoryDocStore();
        this.#boardId = options.boardId ?? DEFAULT_BOARD_ID;
        this.#collection = options.collection ?? DEFAULT_COLLECTION;
        this.#metaCol = `${this.#collection}_meta`;
        this.#now = options.now ?? ( () => Date.now() );
    }

    public get boardId(): string
    {
        return this.#boardId;
    }

    public async headSeq(): Promise<number>
    {
        const meta = await this.#store.get<BoardMeta>( this.#metaCol, this.#boardId );

        return meta?.headSeq ?? 0;
    }

    public async post( input: PostMessageInput ): Promise<BoardMessage>
    {
        const extracted = parseMentions( input.text );
        const explicit = ( input.mentions ?? [] ).map( ( m ) => {return m.toLowerCase();} );
        const mentions = [ ...new Set( [ ...extracted, ...explicit ] ) ];

        const seq = await this.#allocateSeq();
        const message: BoardMessage = {
            seq,
            boardId   : this.#boardId,
            sender    : input.sender,
            text      : input.text,
            mentions,
            timestamp : this.#now(),
            ...( input.metadata !== undefined ? { metadata : structuredClone( input.metadata ) } : {} )
        };

        await this.#store.set(
            this.#collection,
            messageDocId( this.#boardId, seq ),
            message as unknown as Record<string, unknown>
        );

        await this.#notifyWaiters( message );

        return message;
    }

    public async read( options: ReadBoardOptions = {} ): Promise<BoardMessage[]>
    {
        const limit = Math.max( 0, options.limit ?? DEFAULT_READ_LIMIT );
        const all = await this.#store.list<BoardMessage>( this.#collection, { boardId : this.#boardId } );

        all.sort( ( a, b ) => {return a.seq - b.seq;} );

        let filtered = all;

        if( options.since !== undefined )
        {
            const since = options.since;

            filtered = filtered.filter( ( m ) => {return m.seq > since;} );
        }

        if( options.sender !== undefined )
        {
            const sender = options.sender;

            filtered = filtered.filter( ( m ) => {return m.sender === sender;} );
        }

        if( options.mention !== undefined )
        {
            const mention = options.mention.toLowerCase();

            filtered = filtered.filter( ( m ) => {return m.mentions.includes( mention ) || m.mentions.includes( 'all' );} );
        }

        if( limit === 0 ){return [];}

        if( options.since !== undefined )
        {
            return filtered.slice( 0, limit );
        }

        return filtered.slice( Math.max( 0, filtered.length - limit ) );
    }

    public async readSeqs( seqs: number[] ): Promise<BoardMessage[]>
    {
        const results: BoardMessage[] = [];

        for( const seq of seqs )
        {
            const msg = await this.#store.get<BoardMessage>( this.#collection, messageDocId( this.#boardId, seq ) );

            if( msg ){results.push( msg );}
        }

        return results;
    }

    public async wait( options: WaitBoardOptions ): Promise<BoardMessage[]>
    {
        const mentionsOnly = options.mentionsOnly ?? true;

        if( options.signal?.aborted )
        {
            throw new CancelledError( 'MessageBoard wait aborted', options.signal.reason );
        }

        // Race-free check-before-sleep: inspect messages already past `since`.
        const existing = await this.read( { since : options.since, limit : 1_000 } );

        if( options.signal?.aborted )
        {
            throw new CancelledError( 'MessageBoard wait aborted', options.signal.reason );
        }

        if( existing.some( ( m ) => {return matchesRecipient( m, options.recipient, mentionsOnly );} ) )
        {
            return existing;
        }

        return new Promise<BoardMessage[]>( ( resolve, reject ) =>
        {
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            let poller: ReturnType<typeof setInterval> | undefined;

            const onAbort = (): void =>
            {
                if( settled ){return;}

                settled = true;
                cleanup();
                reject( new CancelledError( 'MessageBoard wait aborted', options.signal?.reason ) );
            };

            const cleanup = (): void =>
            {
                this.#waiters.delete( waiter );
                options.signal?.removeEventListener( 'abort', onAbort );

                if( timer !== undefined ){clearTimeout( timer );}

                if( poller !== undefined ){clearInterval( poller );}
            };

            const waiter: Waiter = {
                since     : options.since,
                recipient : options.recipient,
                mentionsOnly,
                resolve   : ( msgs ) =>
                {
                    if( settled ){return;}

                    settled = true;
                    cleanup();
                    resolve( msgs );
                },
                reject : ( err ) =>
                {
                    if( settled ){return;}

                    settled = true;
                    cleanup();
                    reject( err );
                },
                cleanup
            };

            this.#waiters.add( waiter );
            options.signal?.addEventListener( 'abort', onAbort, { once : true } );

            if( options.timeoutMs !== undefined && options.timeoutMs >= 0 )
            {
                timer = setTimeout( () =>
                {
                    waiter.resolve( [] );
                }, options.timeoutMs );
            }

            if( options.pollIntervalMs !== undefined && options.pollIntervalMs > 0 )
            {
                poller = setInterval( () =>
                {
                    void this.read( { since : options.since, limit : 1_000 } ).then( ( msgs ) =>
                    {
                        if( !settled && msgs.some( ( m ) => {return matchesRecipient( m, options.recipient, mentionsOnly );} ) )
                        {
                            waiter.resolve( msgs );
                        }
                    }, ( err ) =>
                    {
                        waiter.reject( err );
                    } );
                }, options.pollIntervalMs );
            }
        } );
    }

    public async clear(): Promise<void>
    {
        const all = await this.#store.list<BoardMessage>( this.#collection, { boardId : this.#boardId } );

        for( const msg of all )
        {
            await this.#store.delete( this.#collection, messageDocId( this.#boardId, msg.seq ) );
        }

        await this.#store.delete( this.#metaCol, this.#boardId );
    }

    async #allocateSeq(): Promise<number>
    {
        for( let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++ )
        {
            const current = await this.#store.getWithMeta<BoardMeta>( this.#metaCol, this.#boardId );
            const nextSeq = ( current?.doc.headSeq ?? 0 ) + 1;
            const res = await this.#store.conditionalWrite(
                this.#metaCol,
                this.#boardId,
                { boardId : this.#boardId, headSeq : nextSeq },
                { expectedVersion : current ? current.version : null }
            );

            if( res.written ){return nextSeq;}
        }

        throw new AIError( `Failed to allocate sequence number for board '${this.#boardId}'`, 'SWARM_BOARD_CONTENTION' );
    }

    async #notifyWaiters( message: BoardMessage ): Promise<void>
    {
        if( this.#waiters.size === 0 ){return;}

        const snapshot = [ ...this.#waiters ];

        for( const waiter of snapshot )
        {
            if( message.seq <= waiter.since ){continue;}

            if( !matchesRecipient( message, waiter.recipient, waiter.mentionsOnly ) ){continue;}

            const msgs = await this.read( { since : waiter.since, limit : 1_000 } );

            waiter.resolve( msgs );
        }
    }
}
