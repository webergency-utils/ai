import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { LanguageModel } from '../core/protocol.js';
import type { ModelCapabilities, ModelRequest, ModelResponse, ModelStreamChunk } from '../core/types.js';
import { scrubSecrets } from '../trace/genai.js';

export type RecordedModelMode = 'replay' | 'record' | 'passthrough';

export type RecordedEntry =
    {
        index     : number
        kind      : 'generate' | 'stream'
        request   : ModelRequest
        response? : ModelResponse
        chunks?   : ModelStreamChunk[]
    };

export interface RecordedModelOptions
{
    inner?    : LanguageModel
    mode      : RecordedModelMode
    tape?     : RecordedEntry[]
    filePath? : string
    redact?   : ( text: string ) => string
    provider? : string
    model?    : string
}

const SECRET_FIELD_KEY_RE = /(^|[._-])(api[._-]?key|authorization|auth[._-]?token|access[._-]?token|x[._-]?api[._-]?key|token|secret|password|passwd|bearer|cookie|credentials?)([._-]|$)/i;

const REDACTED = '[REDACTED]';

function isPlainObject( value: unknown ): value is Record<string, unknown>
{
    return typeof value === 'object' && value !== null && !Array.isArray( value ) && !( value instanceof Uint8Array ) && !( value instanceof Date );
}

function redactAndNormalize( value: unknown, redact: ( text: string ) => string ): unknown
{
    if( typeof value === 'string' )
    {
        return redact( value );
    }

    if( value === null || typeof value === 'number' || typeof value === 'boolean' )
    {
        return value;
    }

    if( value === undefined || typeof value === 'function' || typeof value === 'symbol' )
    {
        return undefined;
    }

    if( value instanceof Uint8Array )
    {
        return {
            __type : 'Uint8Array',
            base64 : Buffer.from( value ).toString( 'base64' ),
            length : value.byteLength
        };
    }

    if( value instanceof Date )
    {
        return value.toISOString();
    }

    if( Array.isArray( value ) )
    {
        return value.map( ( item ) => {return redactAndNormalize( item, redact );} );
    }

    if( isPlainObject( value ) )
    {
        const sortedKeys = Object.keys( value ).sort();
        const out: Record<string, unknown> = {};

        for( const key of sortedKeys )
        {
            if( key === 'signal' || key === 'onAttempt' )
            {
                continue;
            }

            const raw = value[ key ];

            if( raw === undefined || typeof raw === 'function' )
            {
                continue;
            }

            if( SECRET_FIELD_KEY_RE.test( key ) )
            {
                out[ key ] = REDACTED;
                continue;
            }

            out[ key ] = redactAndNormalize( raw, redact );
        }

        return out;
    }

    return String( value );
}

function findFirstDiff( expected: unknown, actual: unknown, path: string = '$' ): string | undefined
{
    if( Object.is( expected, actual ) )
    {
        return undefined;
    }

    if( typeof expected !== typeof actual || expected === null || actual === null )
    {
        return `${path}: expected ${JSON.stringify( expected )}, got ${JSON.stringify( actual )}`;
    }

    if( Array.isArray( expected ) && Array.isArray( actual ) )
    {
        if( expected.length !== actual.length )
        {
            return `${path}.length: expected ${expected.length}, got ${actual.length}`;
        }

        for( let i = 0; i < expected.length; i++ )
        {
            const diff = findFirstDiff( expected[ i ], actual[ i ], `${path}[${i}]` );

            if( diff )
            {
                return diff;
            }
        }

        return undefined;
    }

    if( isPlainObject( expected ) && isPlainObject( actual ) )
    {
        const keys = Array.from( new Set( [ ...Object.keys( expected ), ...Object.keys( actual ) ] ) ).sort();

        for( const key of keys )
        {
            const diff = findFirstDiff( expected[ key ], actual[ key ], `${path}.${key}` );

            if( diff )
            {
                return diff;
            }
        }

        return undefined;
    }

    return `${path}: expected ${JSON.stringify( expected )}, got ${JSON.stringify( actual )}`;
}

export class RecordedLanguageModel implements LanguageModel
{
    public readonly provider      : string;
    public readonly model         : string;
    public readonly capabilities? : ModelCapabilities;

    #inner?    : LanguageModel;
    #mode      : RecordedModelMode;
    #tape      : RecordedEntry[];
    #filePath? : string;
    #redact    : ( text: string ) => string;
    #cursor    : number = 0;
    #loaded    : boolean;

    constructor( options: RecordedModelOptions )
    {
        if( ( options.mode === 'record' || options.mode === 'passthrough' ) && !options.inner )
        {
            throw new Error( `RecordedLanguageModel mode '${options.mode}' requires an inner LanguageModel` );
        }

        this.#inner = options.inner;
        this.#mode = options.mode;
        this.#tape = options.tape ? [ ...options.tape ] : [];
        this.#filePath = options.filePath;
        this.#redact = options.redact ?? scrubSecrets;
        this.#loaded = options.tape !== undefined;
        this.provider = options.provider ?? options.inner?.provider ?? 'recorded';
        this.model = options.model ?? options.inner?.model ?? 'recorded-model';
        this.capabilities = options.inner?.capabilities;
    }

    public get tape(): RecordedEntry[]
    {
        return [ ...this.#tape ];
    }

    public resetCursor(): void
    {
        this.#cursor = 0;
    }

    public async loadTape(): Promise<RecordedEntry[]>
    {
        if( !this.#filePath )
        {
            throw new Error( 'RecordedLanguageModel cannot loadTape() without a filePath' );
        }

        const raw = await readFile( this.#filePath, 'utf8' );
        const parsed: unknown = JSON.parse( raw );

        if( !Array.isArray( parsed ) )
        {
            throw new Error( `RecordedLanguageModel tape at '${this.#filePath}' must be a JSON array` );
        }

        this.#tape = parsed as RecordedEntry[];
        this.#cursor = 0;
        this.#loaded = true;

        return this.tape;
    }

    public async saveTape(): Promise<void>
    {
        if( !this.#filePath )
        {
            throw new Error( 'RecordedLanguageModel cannot saveTape() without a filePath' );
        }

        await mkdir( dirname( this.#filePath ), { recursive : true } );
        await writeFile( this.#filePath, JSON.stringify( this.#tape, null, 4 ), 'utf8' );
    }

    public async generate( request: ModelRequest ): Promise<ModelResponse>
    {
        if( this.#mode === 'passthrough' )
        {
            return await this.#inner!.generate( request );
        }

        if( this.#mode === 'record' )
        {
            const response = await this.#inner!.generate( request );
            const entry: RecordedEntry =
                {
                    index    : this.#tape.length,
                    kind     : 'generate',
                    request  : redactAndNormalize( request, this.#redact ) as ModelRequest,
                    response : redactAndNormalize( response, this.#redact ) as ModelResponse
                };

            this.#tape.push( entry );

            if( this.#filePath )
            {
                await this.saveTape();
            }

            return response;
        }

        const entry = await this.#nextReplayEntry( 'generate', request );

        if( entry.response === undefined )
        {
            throw new Error( `RecordedLanguageModel tape entry at index ${entry.index} has no recorded response` );
        }

        return entry.response;
    }

    public async *stream( request: ModelRequest ): AsyncIterable<ModelStreamChunk>
    {
        if( this.#mode === 'passthrough' )
        {
            yield* this.#inner!.stream( request );

            return;
        }

        if( this.#mode === 'record' )
        {
            const collected: ModelStreamChunk[] = [];

            for await ( const chunk of this.#inner!.stream( request ) )
            {
                collected.push( chunk );
                yield chunk;
            }

            const entry: RecordedEntry =
                {
                    index   : this.#tape.length,
                    kind    : 'stream',
                    request : redactAndNormalize( request, this.#redact ) as ModelRequest,
                    chunks  : redactAndNormalize( collected, this.#redact ) as ModelStreamChunk[]
                };

            this.#tape.push( entry );

            if( this.#filePath )
            {
                await this.saveTape();
            }

            return;
        }

        const entry = await this.#nextReplayEntry( 'stream', request );

        if( entry.chunks === undefined )
        {
            throw new Error( `RecordedLanguageModel tape entry at index ${entry.index} has no recorded chunks` );
        }

        for( const chunk of entry.chunks )
        {
            yield chunk;
        }
    }

    async #nextReplayEntry( kind: 'generate' | 'stream', request: ModelRequest ): Promise<RecordedEntry>
    {
        if( !this.#loaded && this.#filePath )
        {
            await this.loadTape();
        }

        if( this.#cursor >= this.#tape.length )
        {
            throw new Error( `RecordedLanguageModel tape exhausted at index ${this.#cursor} (tape has ${this.#tape.length} entries)` );
        }

        const entry = this.#tape[ this.#cursor ]!;

        if( entry.kind !== kind )
        {
            throw new Error( `RecordedLanguageModel tape mismatch at index ${this.#cursor}: expected kind '${entry.kind}', got '${kind}'` );
        }

        const expectedReq = redactAndNormalize( entry.request, this.#redact );
        const actualReq = redactAndNormalize( request, this.#redact );
        const diff = findFirstDiff( expectedReq, actualReq );

        if( diff )
        {
            throw new Error( `RecordedLanguageModel tape drift at index ${this.#cursor} (${kind}): ${diff}` );
        }

        this.#cursor++;

        return entry;
    }
}

export function createRecordedModel( options: RecordedModelOptions ): RecordedLanguageModel
{
    return new RecordedLanguageModel( options );
}
