import { formatWireEvent } from './mapper.js';
import type { UIEvent, UIWireFormat } from './types.js';

export interface EncodeSSEOptions
{
    format? : UIWireFormat
    signal? : AbortSignal
}

export function encodeSSE(
    events: AsyncIterable<UIEvent>,
    options: EncodeSSEOptions = {}
): ReadableStream<Uint8Array>
{
    const encoder = new TextEncoder();
    const format = options.format ?? 'ui';

    return new ReadableStream<Uint8Array>( {
        async start( controller )
        {
            const onAbort = (): void =>
            {
                try
                {
                    controller.close();
                }
                catch
                {
                    // Stream already closed.
                }
            };

            if( options.signal?.aborted )
            {
                onAbort();

                return;
            }

            options.signal?.addEventListener( 'abort', onAbort, { once : true } );

            try
            {
                for await ( const event of events )
                {
                    if( options.signal?.aborted ){break;}

                    const payload = formatWireEvent( event, format );

                    controller.enqueue( encoder.encode( `data: ${JSON.stringify( payload )}\n\n` ) );
                }

                try
                {
                    controller.close();
                }
                catch
                {
                    // Already closed.
                }
            }
            catch( err: unknown )
            {
                try
                {
                    controller.error( err );
                }
                catch
                {
                    // Already closed or errored.
                }
            }
            finally
            {
                options.signal?.removeEventListener( 'abort', onAbort );
            }
        }
    } );
}

export async function* decodeSSE<T = UIEvent>(
    stream: ReadableStream<Uint8Array>
): AsyncGenerator<T, void>
{
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const parseBlock = ( block: string ): T | undefined =>
    {
        const dataLines: string[] = [];

        for( const rawLine of block.split( '\n' ) )
        {
            const line = rawLine.endsWith( '\r' ) ? rawLine.slice( 0, -1 ) : rawLine;

            if( line.startsWith( 'data:' ) )
            {
                dataLines.push( line.slice( 5 ).trimStart() );
            }
        }

        if( dataLines.length === 0 ){return undefined;}

        const joined = dataLines.join( '\n' );

        if( joined === '' || joined === '[DONE]' ){return undefined;}

        return JSON.parse( joined ) as T;
    };

    try
    {
        for( ;; )
        {
            const { done, value } = await reader.read();

            if( done ){break;}

            buffer += decoder.decode( value, { stream : true } );
            buffer = buffer.replace( /\r\n/g, '\n' );

            let boundary = buffer.indexOf( '\n\n' );

            while( boundary !== -1 )
            {
                const block = buffer.slice( 0, boundary );

                buffer = buffer.slice( boundary + 2 );

                const parsed = parseBlock( block );

                if( parsed !== undefined ){yield parsed;}

                boundary = buffer.indexOf( '\n\n' );
            }
        }

        buffer += decoder.decode();
        buffer = buffer.replace( /\r\n/g, '\n' );

        const tail = parseBlock( buffer );

        if( tail !== undefined ){yield tail;}
    }
    finally
    {
        reader.releaseLock();
    }
}
