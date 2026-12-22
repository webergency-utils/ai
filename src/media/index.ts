export type {
    GeneratedImage,
    ImageGenerationRequest,
    ImageGenerationResponse,
    ImageModel,
    SpeechFormat,
    SpeechModel,
    SpeechRequest,
    SpeechResponse
} from './types.js';

export {
    DEFAULT_GEMINI_IMAGE_MODEL,
    DEFAULT_OPENAI_IMAGE_MODEL,
    GeminiImageAdapter,
    OpenAIImageAdapter,
    createImageModel
} from './image.js';

export {
    DEFAULT_GEMINI_SPEECH_MODEL,
    DEFAULT_OPENAI_SPEECH_MODEL,
    GeminiSpeechAdapter,
    OpenAISpeechAdapter,
    createSpeechModel
} from './speech.js';
