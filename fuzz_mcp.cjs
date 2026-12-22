/**
 * Fuzz target: MCP 2026-07-28 elicitation URL validation, W3C traceparent parsing,
 * and MCPServer stateless/advanced JSON-RPC dispatch.
 * Throws on invariant breaches so Jazzer.js surfaces real defects.
 */
let ai;
let server;

const DANGEROUS_SCHEMES = [ 'javascript:', 'data:', 'file:', 'vbscript:' ];

function isJsonRpcResponse( res )
{
    if( res === undefined || res === null )
    {
        return true;
    }

    return typeof res === 'object'
        && res.jsonrpc === '2.0'
        && ( 'result' in res || ( 'error' in res && typeof res.error === 'object' && typeof res.error.code === 'number' ) );
}

module.exports.fuzz = async function( data )
{
    if( !ai )
    {
        ai = await import( './dist/index.js' );
        server = new ai.MCPServer( { name : 'fuzz-mcp', version : '0.1.0', subscriptions : true } );
        server.registerTool(
            {
                name        : 'echo',
                description : 'Echo input',
                parameters  : { type : 'object', properties : { text : { type : 'string' } } }
            },
            async ( args ) => {return { echoed : String( args.text ?? '' ) };}
        );
        server.registerTaskTool(
            {
                name        : 'slow',
                description : 'Task tool',
                parameters  : { type : 'object' }
            },
            async () => {return 'done';}
        );
    }

    if( !data || data.length < 2 )
    {
        return;
    }

    const str = data.toString( 'utf8' );

    // 1. Elicitation URL validation: must never allow dangerous schemes
    try
    {
        const validated = ai.validateElicitationRequest( {
            mode    : 'url',
            message : 'Open authorization page',
            url     : str
        } );
        const lower = String( validated.url ?? '' ).trim().toLowerCase();

        for( const scheme of DANGEROUS_SCHEMES )
        {
            if( lower.startsWith( scheme ) )
            {
                throw new Error( `validateElicitationRequest accepted unsafe scheme: ${scheme}` );
            }
        }
    }
    catch( err )
    {
        if( err?.name !== 'AIError' )
        {
            throw err;
        }
    }

    // 2. W3C traceparent parser must never throw
    const parsedTrace = ai.fromTraceparent( str );

    if( parsedTrace !== undefined )
    {
        if( typeof parsedTrace.traceId !== 'string' || typeof parsedTrace.spanId !== 'string' )
        {
            throw new Error( 'fromTraceparent returned malformed trace object' );
        }
    }

    // 3. MCPServer.handleMessage with fuzzed JSON-RPC requests
    const methods = [
        'server/discover',
        'tools/list',
        'tools/call',
        'subscriptions/listen',
        'tasks/get',
        'tasks/cancel',
        'tasks/update',
        'tasks/list',
        str.slice( 0, 24 )
    ];
    const method = methods[ data[0] % methods.length ];
    const connection = {
        initialized     : ( data[1] & 1 ) === 1,
        protocolVersion : ( data[1] & 2 ) === 2 ? '2026-07-28' : '2025-11-25'
    };

    const response = await server.handleMessage(
        {
            jsonrpc : '2.0',
            id      : data[0],
            method,
            params  : {
                _meta  : { 'io.modelcontextprotocol/protocolVersion' : ( data[1] & 4 ) === 4 ? '2026-07-28' : str.slice( 0, 12 ) },
                name   : ( data[1] & 8 ) === 8 ? 'echo' : str.slice( 0, 12 ),
                taskId : str.slice( 0, 20 ),
                arguments : { text : str.slice( 0, 32 ) }
            }
        },
        connection
    );

    if( !isJsonRpcResponse( response ) )
    {
        throw new Error( `MCPServer.handleMessage returned invalid JSON-RPC response: ${JSON.stringify( response )}` );
    }
};
