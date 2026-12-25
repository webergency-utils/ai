import { spawn } from 'node:child_process';
import { AIError } from '../core/error.js';
import type { DaemonHandle, DaemonStatus, ExecOptions, ExecResult } from './types.js';

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;

function appendBounded(
    current: string,
    chunk: Buffer,
    maxBytes: number
): { value : string, truncated : boolean }
{
    const next = `${current}${chunk.toString( 'utf8' )}`;

    if( Buffer.byteLength( next, 'utf8' ) <= maxBytes )
    {
        return { value : next, truncated : false };
    }

    return { value : next.slice( -maxBytes ), truncated : true };
}

export class ProcessManager
{
    readonly #daemons = new Map<string, DaemonHandle>();

    public exec( command: string, options: ExecOptions = {} ): Promise<ExecResult>
    {
        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

        return new Promise<ExecResult>( ( resolve, reject ) =>
        {
            const child = spawn( command, {
                shell : true,
                cwd   : options.cwd,
                env   : options.env ?? process.env,
                stdio : [ 'ignore', 'pipe', 'pipe' ]
            } );

            let stdout = '';
            let stderr = '';
            let truncated = false;
            let timedOut = false;
            let settled = false;

            const onAbort = (): void =>
            {
                child.kill( 'SIGTERM' );
            };

            const timer = timeoutMs > 0
                ? setTimeout( () =>
                {
                    timedOut = true;
                    child.kill( 'SIGTERM' );
                }, timeoutMs )
                : undefined;

            options.signal?.addEventListener( 'abort', onAbort, { once : true } );

            const cleanup = (): void =>
            {
                if( timer !== undefined ){clearTimeout( timer );}

                options.signal?.removeEventListener( 'abort', onAbort );
            };

            child.stdout.on( 'data', ( chunk: Buffer ) =>
            {
                const next = appendBounded( stdout, chunk, maxOutputBytes );

                stdout = next.value;
                truncated = truncated || next.truncated;
            } );

            child.stderr.on( 'data', ( chunk: Buffer ) =>
            {
                const next = appendBounded( stderr, chunk, maxOutputBytes );

                stderr = next.value;
                truncated = truncated || next.truncated;
            } );

            child.on( 'error', ( err ) =>
            {
                if( settled ){return;}

                settled = true;
                cleanup();
                reject( err );
            } );

            child.on( 'close', ( exitCode, signal ) =>
            {
                if( settled ){return;}

                settled = true;
                cleanup();
                resolve( { stdout, stderr, exitCode, signal, timedOut, truncated } );
            } );
        } );
    }

    public spawnDaemon( id: string, command: string, options: ExecOptions = {} ): DaemonHandle
    {
        if( this.#daemons.get( id )?.status() === 'running' )
        {
            throw new AIError( `Daemon '${id}' is already running`, 'FACTORY_DAEMON_EXISTS', { id } );
        }

        const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
        const child = spawn( command, {
            shell : true,
            cwd   : options.cwd,
            env   : options.env ?? process.env,
            stdio : [ 'ignore', 'pipe', 'pipe' ]
        } );

        let stdout = '';
        let stderr = '';
        let truncated = false;
        let currentStatus: DaemonStatus = 'running';

        child.stdout.on( 'data', ( chunk: Buffer ) =>
        {
            const next = appendBounded( stdout, chunk, maxOutputBytes );

            stdout = next.value;
            truncated = truncated || next.truncated;
        } );

        child.stderr.on( 'data', ( chunk: Buffer ) =>
        {
            const next = appendBounded( stderr, chunk, maxOutputBytes );

            stderr = next.value;
            truncated = truncated || next.truncated;
        } );

        const exitPromise = new Promise<ExecResult>( ( resolve ) =>
        {
            child.on( 'close', ( exitCode, signal ) =>
            {
                currentStatus = 'exited';
                resolve( { stdout, stderr, exitCode, signal, timedOut : false, truncated } );
            } );
        } );

        const handle: DaemonHandle = {
            id,
            status      : () => currentStatus,
            readOutput  : () => ( { stdout, stderr } ),
            waitForExit : () => exitPromise,
            kill        : ( signal: NodeJS.Signals = 'SIGTERM' ) =>
            {
                if( currentStatus === 'running' )
                {
                    child.kill( signal );
                }
            }
        };

        this.#daemons.set( id, handle );

        return handle;
    }

    public listDaemons(): DaemonHandle[]
    {
        return [ ...this.#daemons.values() ];
    }

    public async killAll(): Promise<void>
    {
        const running = [ ...this.#daemons.values() ].filter( ( d ) => {return d.status() === 'running';} );

        for( const d of running )
        {
            d.kill( 'SIGTERM' );
        }

        await Promise.all( running.map( ( d ) => {return d.waitForExit();} ) );
    }
}
