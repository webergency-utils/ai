import { describe, it, expect, vi, afterEach } from 'vitest';
import {
    DEFAULT_GEMINI_IMAGE_MODEL,
    DEFAULT_OPENAI_IMAGE_MODEL,
    DEFAULT_GEMINI_SPEECH_MODEL,
    DEFAULT_OPENAI_SPEECH_MODEL,
    GeminiImageAdapter,
    OpenAIImageAdapter,
    GeminiSpeechAdapter,
    OpenAISpeechAdapter,
    createImageModel,
    createSpeechModel
} from '../../src/media/index.js';
import { CapabilityError, InvalidInputError, ProviderError } from '../../src/core/error.js';

function jsonResponse( body: unknown, status: number = 200 ): Response
{
    return new Response( JSON.stringify( body ), {
        status,
        headers : { 'content-type' : 'application/json' }
    } );
}

describe( 'media image adapters', () =>
{
    afterEach( () =>
    {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    } );

    it( 'creates image models for gemini and openai and rejects unsupported providers', () =>
    {
        const gemini = createImageModel( { provider : 'gemini', model : '' } );
        const openai = createImageModel( { provider : 'OPENAI', model : '' } );

        expect( gemini ).toBeInstanceOf( GeminiImageAdapter );
        expect( gemini.model ).toBe( DEFAULT_GEMINI_IMAGE_MODEL );
        expect( openai ).toBeInstanceOf( OpenAIImageAdapter );
        expect( openai.model ).toBe( DEFAULT_OPENAI_IMAGE_MODEL );
        expect( () => createImageModel( { provider : 'anthropic', model : 'claude' } ) ).toThrow( CapabilityError );
    } );

    it( 'generates images via Gemini with reference images, config options, and usage', async () =>
    {
        const fetchMock = vi.fn().mockResolvedValue( jsonResponse( {
            modelVersion : 'gemini-nano-banana-2.1-001',
            candidates   : [
                {
                    content : {
                        parts : [
                            { text : 'Generated' },
                            { inlineData : { mimeType : 'image/webp', data : 'AQID' } },
                            { inlineData : { data : 'BAUG' } }
                        ]
                    }
                }
            ],
            usageMetadata : {
                promptTokenCount     : 12,
                candidatesTokenCount : 120,
                totalTokenCount      : 132,
                thoughtsTokenCount   : 10
            }
        } ) );

        vi.stubGlobal( 'fetch', fetchMock );

        const model = new GeminiImageAdapter( {
            provider      : 'gemini',
            model         : 'models/custom-image',
            apiKey        : 'gem-key',
            baseUrl       : 'https://example.test/v1beta',
            vendorOptions : { safetySettings : [] }
        } );

        const result = await model.generate( {
            prompt          : 'A serene mountain lake',
            n               : 2,
            aspectRatio     : '16:9',
            size            : '2K',
            retry           : false,
            referenceImages : [
                { type : 'image', mimeType : 'image/png', data : new Uint8Array( [ 1, 2, 3 ] ) },
                { type : 'image', mimeType : 'image/jpeg', url : 'https://example.test/ref.jpg' }
            ]
        } );

        expect( fetchMock ).toHaveBeenCalledTimes( 1 );
        const [ url, init ] = fetchMock.mock.calls[0];
        const body = JSON.parse( init.body );

        expect( url ).toBe( 'https://example.test/v1beta/models/custom-image:generateContent' );
        expect( init.headers['x-goog-api-key'] ).toBe( 'gem-key' );
        expect( body.generationConfig.responseModalities ).toEqual( [ 'IMAGE' ] );
        expect( body.generationConfig.imageConfig ).toEqual( { aspectRatio : '16:9', imageSize : '2K' } );
        expect( body.generationConfig.candidateCount ).toBe( 2 );
        expect( body.safetySettings ).toEqual( [] );
        expect( body.contents[0].parts ).toHaveLength( 3 );
        expect( body.contents[0].parts[1].inlineData ).toEqual( { mimeType : 'image/png', data : 'AQID' } );
        expect( body.contents[0].parts[2].fileData ).toEqual( { mimeType : 'image/jpeg', fileUri : 'https://example.test/ref.jpg' } );

        expect( result.model ).toBe( 'gemini-nano-banana-2.1-001' );
        expect( result.images ).toEqual( [
            { mimeType : 'image/webp', data : 'AQID' },
            { mimeType : 'image/png', data : 'BAUG' }
        ] );
        expect( result.usage?.promptTokens ).toBe( 12 );
        expect( result.usage?.completionTokens ).toBe( 120 );
        expect( result.usage?.totalTokens ).toBe( 132 );
        expect( result.usage?.reasoningTokens ).toBe( 10 );
        expect( result.usageMissing ).toBeUndefined();
    } );

    it( 'handles Gemini missing usage, invalid reference image, empty usage, and missing image parts', async () =>
    {
        const model = new GeminiImageAdapter( { provider : 'gemini', model : '', apiKey : 'gem-key' } );

        await expect( model.generate( {
            prompt          : 'Broken ref',
            referenceImages : [ { type : 'image', mimeType : 'image/png' } ]
        } ) ).rejects.toThrow( InvalidInputError );

        vi.stubGlobal( 'fetch', vi.fn().mockResolvedValueOnce( jsonResponse( {
            candidates : [ { content : { parts : [ { inlineData : { mimeType : 'image/png', data : 'AA==' } } ] } } ]
        } ) ).mockResolvedValueOnce( jsonResponse( {
            candidates    : [ { content : { parts : [ { inlineData : { mimeType : 'image/png', data : 'AA==' } } ] } } ],
            usageMetadata : {}
        } ) ).mockResolvedValueOnce( jsonResponse( {
            candidates    : [ { content : { parts : [ { inlineData : { mimeType : 'image/png', data : 'AA==' } } ] } } ],
            usageMetadata : { promptTokenCount : 5 }
        } ) ).mockResolvedValueOnce( jsonResponse( {
            candidates : [ { content : { parts : [ { text : 'no image' } ] } } ]
        } ) ) );

        const noUsage = await model.generate( { prompt : 'no usage' } );
        expect( noUsage.usageMissing ).toBe( true );

        const emptyUsage = await model.generate( { prompt : 'empty usage' } );
        expect( emptyUsage.usageMissing ).toBe( true );

        const partialUsage = await model.generate( { prompt : 'partial usage', retry : { maxRetries : 0 } } );
        expect( partialUsage.usage?.totalTokens ).toBe( 5 );

        await expect( model.generate( { prompt : 'no image' } ) ).rejects.toThrow( ProviderError );
    } );

    it( 'generates images via OpenAI with b64_json, url, output formats, and usage', async () =>
    {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce( jsonResponse( {
                model         : 'gpt-image-1',
                output_format : 'webp',
                data          : [
                    { b64_json : 'AAAA', revised_prompt : 'refined' },
                    { url : 'https://example.test/out.webp' },
                    {}
                ],
                usage : { input_tokens : 20, output_tokens : 80, total_tokens : 100 }
            } ) )
            .mockResolvedValueOnce( jsonResponse( {
                output_format : 'jpeg',
                data          : [ { b64_json : 'BBBB' } ]
            } ) )
            .mockResolvedValueOnce( jsonResponse( {
                data : [ { url : 'https://example.test/default.png' } ]
            } ) )
            .mockResolvedValueOnce( jsonResponse( {
                data  : [ { b64_json : 'CCCC' } ],
                usage : { input_tokens : 10 }
            } ) );

        vi.stubGlobal( 'fetch', fetchMock );

        const model = new OpenAIImageAdapter( {
            provider      : 'openai',
            model         : '',
            apiKey        : 'oai-key',
            baseUrl       : 'https://openai.test/v1',
            vendorOptions : { quality : 'high' }
        } );

        const first = await model.generate( { prompt : 'A cat', n : 2, size : '1024x1024', retry : false } );
        const [ url, init ] = fetchMock.mock.calls[0];
        const body = JSON.parse( init.body );

        expect( url ).toBe( 'https://openai.test/v1/images/generations' );
        expect( init.headers.Authorization ).toBe( 'Bearer oai-key' );
        expect( body ).toEqual( {
            model   : DEFAULT_OPENAI_IMAGE_MODEL,
            prompt  : 'A cat',
            n       : 2,
            size    : '1024x1024',
            quality : 'high'
        } );
        expect( first.images ).toEqual( [
            { mimeType : 'image/webp', data : 'AAAA', revisedPrompt : 'refined' },
            { mimeType : 'image/webp', url : 'https://example.test/out.webp' }
        ] );
        expect( first.usage?.totalTokens ).toBe( 100 );

        const second = await model.generate( { prompt : 'jpeg', retry : { maxRetries : 0 } } );
        expect( second.images[0].mimeType ).toBe( 'image/jpeg' );
        expect( second.usageMissing ).toBe( true );

        const third = await model.generate( { prompt : 'png' } );
        expect( third.images[0].mimeType ).toBe( 'image/png' );
        expect( third.usageMissing ).toBe( true );

        const fourth = await model.generate( { prompt : 'partial' } );
        expect( fourth.usage?.totalTokens ).toBe( 10 );
    } );

    it( 'throws ProviderError on malformed OpenAI image responses and HTTP errors', async () =>
    {
        vi.stubGlobal( 'fetch', vi.fn()
            .mockResolvedValueOnce( jsonResponse( {} ) )
            .mockResolvedValueOnce( jsonResponse( { data : [ {} ] } ) )
            .mockResolvedValueOnce( jsonResponse( { error : { message : 'Bad request' } }, 400 ) ) );

        const model = new OpenAIImageAdapter( { provider : 'openai', model : 'gpt-image-1', apiKey : 'k' } );

        await expect( model.generate( { prompt : 'no data' } ) ).rejects.toThrow( ProviderError );
        await expect( model.generate( { prompt : 'empty' } ) ).rejects.toThrow( ProviderError );
        await expect( model.generate( { prompt : 'http 400', retry : false } ) ).rejects.toThrow( ProviderError );
    } );
} );

describe( 'media speech adapters', () =>
{
    afterEach( () =>
    {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    } );

    it( 'creates speech models for gemini and openai and rejects unsupported providers', () =>
    {
        const gemini = createSpeechModel( { provider : 'gemini', model : '' } );
        const openai = createSpeechModel( { provider : 'openai', model : '' } );

        expect( gemini ).toBeInstanceOf( GeminiSpeechAdapter );
        expect( gemini.model ).toBe( DEFAULT_GEMINI_SPEECH_MODEL );
        expect( openai ).toBeInstanceOf( OpenAISpeechAdapter );
        expect( openai.model ).toBe( DEFAULT_OPENAI_SPEECH_MODEL );
        expect( () => createSpeechModel( { provider : 'mistral', model : 'm' } ) ).toThrow( CapabilityError );
    } );

    it( 'synthesizes speech via Gemini with voice, style, usage, and missing usage cases', async () =>
    {
        const sampleBase64 = btoa( 'hello-audio' );
        const fetchMock = vi.fn()
            .mockResolvedValueOnce( jsonResponse( {
                modelVersion : 'gemini-3.8-flash-tts-001',
                candidates   : [
                    {
                        content : {
                            parts : [
                                { text : 'ignored' },
                                { inlineData : { mimeType : 'audio/wav', data : sampleBase64 } }
                            ]
                        }
                    }
                ],
                usageMetadata : {
                    promptTokenCount     : 8,
                    candidatesTokenCount : 40,
                    totalTokenCount      : 48,
                    thoughtsTokenCount   : 2
                }
            } ) )
            .mockResolvedValueOnce( jsonResponse( {
                candidates : [ { content : { parts : [ { inlineData : { data : sampleBase64 } } ] } } ]
            } ) )
            .mockResolvedValueOnce( jsonResponse( {
                candidates    : [ { content : { parts : [ { inlineData : { data : sampleBase64 } } ] } } ],
                usageMetadata : {}
            } ) )
            .mockResolvedValueOnce( jsonResponse( {
                candidates    : [ { content : { parts : [ { inlineData : { data : sampleBase64 } } ] } } ],
                usageMetadata : { candidatesTokenCount : 7 }
            } ) )
            .mockResolvedValueOnce( jsonResponse( {
                candidates : [ { content : { parts : [] } } ]
            } ) );

        vi.stubGlobal( 'fetch', fetchMock );

        const model = new GeminiSpeechAdapter( {
            provider      : 'gemini',
            model         : '',
            apiKey        : 'gem-key',
            baseUrl       : 'https://gem.test/v1beta',
            vendorOptions : { customFlag : true }
        } );

        const first = await model.synthesize( {
            text   : 'Hello world',
            voice  : 'Kore',
            style  : 'Warm and calm',
            format : 'wav',
            retry  : false
        } );
        const [ url, init ] = fetchMock.mock.calls[0];
        const body = JSON.parse( init.body );

        expect( url ).toBe( `https://gem.test/v1beta/models/${DEFAULT_GEMINI_SPEECH_MODEL}:generateContent` );
        expect( body.generationConfig.responseModalities ).toEqual( [ 'AUDIO' ] );
        expect( body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName ).toBe( 'Kore' );
        expect( body.systemInstruction.parts[0].text ).toBe( 'Warm and calm' );
        expect( body.customFlag ).toBe( true );
        expect( new TextDecoder().decode( first.audio ) ).toBe( 'hello-audio' );
        expect( first.mimeType ).toBe( 'audio/wav' );
        expect( first.usage?.reasoningTokens ).toBe( 2 );

        const pcm = await model.synthesize( { text : 'pcm', format : 'pcm', retry : { maxRetries : 0 } } );
        expect( pcm.mimeType ).toBe( 'audio/pcm' );
        expect( pcm.usageMissing ).toBe( true );

        const ogg = await model.synthesize( { text : 'ogg', format : 'ogg' } );
        expect( ogg.mimeType ).toBe( 'audio/ogg' );
        expect( ogg.usageMissing ).toBe( true );

        const mp3 = await model.synthesize( { text : 'mp3', format : 'mp3' } );
        expect( mp3.mimeType ).toBe( 'audio/mpeg' );
        expect( mp3.usage?.totalTokens ).toBe( 7 );

        await expect( model.synthesize( { text : 'empty' } ) ).rejects.toThrow( ProviderError );
    } );

    it( 'synthesizes speech via OpenAI reading bytes and content-type header', async () =>
    {
        const bytes = new Uint8Array( [ 10, 20, 30, 40 ] );
        const fetchMock = vi.fn()
            .mockResolvedValueOnce( new Response( bytes, {
                status  : 200,
                headers : { 'content-type' : 'audio/wav; charset=binary' }
            } ) )
            .mockResolvedValueOnce( new Response( bytes, { status : 200 } ) )
            .mockResolvedValueOnce( jsonResponse( { error : { message : 'Invalid voice' } }, 400 ) );

        vi.stubGlobal( 'fetch', fetchMock );

        const model = new OpenAISpeechAdapter( {
            provider      : 'openai',
            model         : '',
            apiKey        : 'oai-key',
            baseUrl       : 'https://oai.test/v1',
            vendorOptions : { stream_format : 'audio' }
        } );

        const first = await model.synthesize( {
            text   : 'Hi there',
            voice  : 'nova',
            style  : 'Energetic',
            format : 'wav',
            speed  : 1.25,
            retry  : false
        } );
        const [ url, init ] = fetchMock.mock.calls[0];
        const body = JSON.parse( init.body );

        expect( url ).toBe( 'https://oai.test/v1/audio/speech' );
        expect( init.headers.Authorization ).toBe( 'Bearer oai-key' );
        expect( body ).toEqual( {
            model           : DEFAULT_OPENAI_SPEECH_MODEL,
            input           : 'Hi there',
            voice           : 'nova',
            response_format : 'wav',
            instructions    : 'Energetic',
            speed           : 1.25,
            stream_format   : 'audio'
        } );
        expect( first.audio ).toEqual( bytes );
        expect( first.mimeType ).toBe( 'audio/wav' );
        expect( first.usageMissing ).toBe( true );

        const second = await model.synthesize( { text : 'Default mime', retry : { maxRetries : 0 } } );
        expect( second.mimeType ).toBe( 'audio/mpeg' );

        await expect( model.synthesize( { text : 'Fail', retry : false } ) ).rejects.toThrow( ProviderError );
    } );
} );
