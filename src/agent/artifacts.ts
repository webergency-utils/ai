import type { ExecutionContext } from './context.js';
import type { IFileStore } from '../storage/file.js';

const DEFAULT_MAX_INLINE_CHARS = 16_000;
const DEFAULT_PREVIEW_HEAD_CHARS = 2_000;
const DEFAULT_PREVIEW_TAIL_CHARS = 1_000;
const DEFAULT_PATH_PREFIX = 'tool-artifacts';

export interface ArtifactOffloadConfig
{
    store             : IFileStore
    maxInlineChars?   : number
    previewHeadChars? : number
    previewTailChars? : number
    pathPrefix?       : string
}

export interface ArtifactOffloadInput
{
    content    : string
    threadId   : string
    runId      : string
    toolCallId : string
    toolName   : string
    context?   : ExecutionContext
}

export interface ArtifactOffloadResult
{
    content       : string
    offloaded     : boolean
    artifactPath? : string
    originalChars : number
    inlineChars   : number
    byteSize?     : number
}

function sanitizeSegment( value: string ): string
{
    const cleaned = value.replace( /[^a-zA-Z0-9._-]/g, '_' );

    return cleaned.length > 0 ? cleaned : 'unnamed';
}

function byteLengthOf( value: string ): number
{
    return new TextEncoder().encode( value ).byteLength;
}

export async function offloadToolOutput(
    input: ArtifactOffloadInput,
    config: ArtifactOffloadConfig
): Promise<ArtifactOffloadResult>
{
    const maxInlineChars = Math.max( 0, config.maxInlineChars ?? DEFAULT_MAX_INLINE_CHARS );
    const originalChars = input.content.length;

    if( originalChars <= maxInlineChars )
    {
        return {
            content     : input.content,
            offloaded   : false,
            originalChars,
            inlineChars : originalChars
        };
    }

    const headChars = Math.max( 0, config.previewHeadChars ?? DEFAULT_PREVIEW_HEAD_CHARS );
    const tailChars = Math.max( 0, config.previewTailChars ?? DEFAULT_PREVIEW_TAIL_CHARS );
    const prefix = ( config.pathPrefix ?? DEFAULT_PATH_PREFIX ).replace( /^\/+|\/+$/g, '' );
    const filename = `${sanitizeSegment( input.toolCallId )}_${sanitizeSegment( input.toolName )}.txt`;
    const artifactPath = [
        prefix,
        sanitizeSegment( input.threadId ),
        sanitizeSegment( input.runId ),
        filename
    ].filter( Boolean ).join( '/' );

    const metadata = await config.store.write(
        artifactPath,
        input.content,
        {
            context     : input.context,
            contentType : 'text/plain; charset=utf-8'
        }
    );
    const byteSize = metadata?.size ?? byteLengthOf( input.content );
    const head = headChars > 0 ? input.content.slice( 0, headChars ) : '';
    const tail = tailChars > 0 && originalChars > headChars
        ? input.content.slice( Math.max( headChars, originalChars - tailChars ) )
        : '';
    const omittedChars = Math.max( 0, originalChars - head.length - tail.length );
    const notice = `\n\n[Output truncated: ${omittedChars} chars omitted (original ${originalChars} chars / ${byteSize} bytes). Full output stored at artifact '${artifactPath}'.]\n\n`;
    const inlineContent = tail.length > 0
        ? `${head}${notice}${tail}`
        : `${head}${notice.trimEnd()}`;

    return {
        content     : inlineContent,
        offloaded   : true,
        artifactPath,
        originalChars,
        inlineChars : inlineContent.length,
        byteSize
    };
}
