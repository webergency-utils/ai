import { AIError } from '../core/error.js';
import type { MCPElicitationRequest, MCPElicitationResult } from './types.js';

function isPlainObject( value: unknown ): value is Record<string, unknown>
{
    return value !== null && typeof value === 'object' && !Array.isArray( value );
}

function isSafeElicitationUrl( rawUrl: string ): boolean
{
    let parsed: URL;

    try
    {
        parsed = new URL( rawUrl );
    }
    catch
    {
        return false;
    }

    if( parsed.protocol === 'https:' )
    {
        return true;
    }

    if( parsed.protocol === 'http:' && ( parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' ) )
    {
        return true;
    }

    return false;
}

/**
 * Validates an incoming or outgoing MCP elicitation request (`form` or `url` mode).
 * Rejects non-HTTPS URLs except local loopback dev endpoints (`http://localhost`, `http://127.0.0.1`).
 */
export function validateElicitationRequest( raw: unknown ): MCPElicitationRequest
{
    if( !isPlainObject( raw ) )
    {
        throw new AIError( 'Elicitation request must be an object', 'INVALID_INPUT' );
    }

    const mode = raw.mode;

    if( mode !== 'form' && mode !== 'url' )
    {
        throw new AIError( "Elicitation request 'mode' must be 'form' or 'url'", 'INVALID_INPUT', { mode } );
    }

    const message = raw.message;

    if( typeof message !== 'string' || message.trim().length === 0 )
    {
        throw new AIError( "Elicitation request 'message' must be a non-empty string", 'INVALID_INPUT' );
    }

    const normalized: MCPElicitationRequest = { mode, message };

    if( raw.elicitationId !== undefined )
    {
        if( typeof raw.elicitationId !== 'string' || raw.elicitationId.trim().length === 0 )
        {
            throw new AIError( "Elicitation request 'elicitationId' must be a non-empty string", 'INVALID_INPUT' );
        }

        normalized.elicitationId = raw.elicitationId;
    }

    if( mode === 'url' )
    {
        if( typeof raw.url !== 'string' || raw.url.trim().length === 0 )
        {
            throw new AIError( "URL elicitation request requires a non-empty 'url'", 'INVALID_INPUT' );
        }

        if( !isSafeElicitationUrl( raw.url ) )
        {
            throw new AIError(
                `Unsafe elicitation URL '${raw.url}': only https: (or http://localhost / http://127.0.0.1) is allowed`,
                'INVALID_INPUT',
                { url : raw.url }
            );
        }

        normalized.url = raw.url;

        return normalized;
    }

    if( raw.requestedSchema !== undefined )
    {
        if( !isPlainObject( raw.requestedSchema ) )
        {
            throw new AIError( "Form elicitation 'requestedSchema' must be a plain object", 'INVALID_INPUT' );
        }

        normalized.requestedSchema = raw.requestedSchema;
    }

    return normalized;
}

/**
 * Validates an MCP elicitation response returned by a client or user prompt.
 */
export function validateElicitationResult( raw: unknown ): MCPElicitationResult
{
    if( !isPlainObject( raw ) )
    {
        throw new AIError( 'Elicitation result must be an object', 'INVALID_INPUT' );
    }

    const action = raw.action;

    if( action !== 'accept' && action !== 'decline' && action !== 'cancel' )
    {
        throw new AIError( "Elicitation result 'action' must be 'accept', 'decline', or 'cancel'", 'INVALID_INPUT', { action } );
    }

    const normalized: MCPElicitationResult = { action };

    if( raw.content !== undefined )
    {
        if( !isPlainObject( raw.content ) )
        {
            throw new AIError( "Elicitation result 'content' must be a plain object", 'INVALID_INPUT' );
        }

        normalized.content = raw.content;
    }

    return normalized;
}

/**
 * Builds a validated elicitation request, assigning a UUID `elicitationId` for `url` mode when omitted.
 */
export function createElicitationRequest( input: MCPElicitationRequest ): MCPElicitationRequest
{
    const validated = validateElicitationRequest( input );

    if( validated.mode === 'url' && !validated.elicitationId )
    {
        validated.elicitationId = crypto.randomUUID();
    }

    return validated;
}
