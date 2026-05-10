import { md5 } from 'js-md5';
import {
  GeminiSpeechTTS,
  GeminiTTSPayload,
  GEMINI_TTS_MODEL,
  getGeminiTTSPayloadHash,
} from '@/libs/geminiTTS';
import { TOCItem } from '@/libs/document';
import { AppService } from '@/types/system';
import { FoliateView } from '@/types/view';
import { createRejectFilter } from '@/utils/node';
import { parseSSMLMarks } from '@/utils/ssml';
import {
  applySpeakerAttribution,
  buildSpeakerVoiceMap,
  getNarratorVoice,
  getSpeakerVoiceProfileHash,
  getVoiceForSpeaker,
} from './speaker';
import { SpeakerVoiceProfile, TTSMark } from './types';

export type CurrentTocSection = {
  sectionIndex: number;
  sectionId: string;
  sectionHref: string;
  label: string;
  tocItem?: TOCItem;
};

export type PreparedAudioSignature = {
  bookHash: string;
  sectionId: string;
  sectionHref: string;
  contentHash: string;
  geminiModelId: string;
  language: string;
  selectedNarratorVoice: string;
  speakerVoiceProfileHash: string;
};

export type PreparedAudioSegmentManifest = {
  index: number;
  markName: string;
  textHash: string;
  payloadHash: string;
  path: string;
  contentType: string;
  byteLength: number;
  speakerId: string;
  voice: string;
  language: string;
};

export type PreparedAudioManifest = {
  version: 1;
  signature: PreparedAudioSignature;
  signatureHash: string;
  createdAt: number;
  speakerVoiceProfiles: SpeakerVoiceProfile[];
  segments: PreparedAudioSegmentManifest[];
};

export type PreparedSectionAudio = {
  manifest: PreparedAudioManifest;
  getAudioUrlForPayload: (payload: GeminiTTSPayload) => Promise<string | null>;
  dispose: () => void;
};

export type PreparedSectionGenerationProgress = {
  generated: number;
  total: number;
};

type CollectSectionTTSMarksOptions = {
  view: FoliateView;
  sectionIndex: number;
  primaryLang?: string;
  preprocessSSML?: (ssml: string) => Promise<string | undefined>;
};

type GenerateSectionAudioOptions = {
  appService: AppService;
  signature: PreparedAudioSignature;
  marks: TTSMark[];
  speakerVoiceProfiles: SpeakerVoiceProfile[];
  selectedNarratorVoice: string;
  rate: number;
  synthesizeSegment: (
    payload: GeminiTTSPayload,
    mark: TTSMark,
    index: number,
  ) => Promise<{ blob: Blob; contentType: string }>;
  onProgress?: (progress: PreparedSectionGenerationProgress) => void;
};

const CACHE_ROOT = 'tts/gemini';
const MANIFEST_FILE = 'manifest.json';
const MAX_TTS_SEGMENT_CHARS = 4000;
const WAV_HEADER_MIN_BYTES = 12;

const normalizePathPart = (part: string) => part.replace(/[^a-zA-Z0-9._-]/g, '_') || 'unknown';

const flattenTOC = (items: TOCItem[] = []): TOCItem[] =>
  items.flatMap((item) => [item, ...flattenTOC(item.subitems || [])]);

const findSectionIndexFromHref = (view: FoliateView, href?: string) => {
  if (!href) return -1;

  const tocItem = flattenTOC(view.book.toc || []).find((item) => item.href === href);
  if (tocItem && Number.isFinite(tocItem.index)) {
    return tocItem.index;
  }

  try {
    const [sectionId] = view.book.splitTOCHref?.(href) || [];
    if (typeof sectionId === 'number') return sectionId;
    if (typeof sectionId === 'string') {
      const byId = view.book.sections?.findIndex((section) => section.id === sectionId);
      if (byId >= 0) return byId;
    }
  } catch {
    // Fall back to the current renderer index below.
  }

  return -1;
};

export const extractCurrentTocSection = (
  view: FoliateView,
  options: { preferredHref?: string; fallbackSectionIndex?: number } = {},
): CurrentTocSection | null => {
  const sections = view.book.sections || [];
  if (!sections.length) return null;

  const toc = flattenTOC(view.book.toc || []);
  const tocItem = options.preferredHref
    ? toc.find((item) => item.href === options.preferredHref)
    : undefined;
  const hrefSectionIndex = findSectionIndexFromHref(view, options.preferredHref);
  const rendererIndex = view.renderer.primaryIndex;
  const sectionIndex =
    hrefSectionIndex >= 0
      ? hrefSectionIndex
      : options.fallbackSectionIndex !== undefined
        ? options.fallbackSectionIndex
        : rendererIndex;

  if (sectionIndex < 0 || sectionIndex >= sections.length) return null;

  const section = sections[sectionIndex]!;
  return {
    sectionIndex,
    sectionId: section.id || String(sectionIndex),
    sectionHref: tocItem?.href || section.href || section.id || String(sectionIndex),
    label: tocItem?.label || section.href || section.id || `Section ${sectionIndex + 1}`,
    tocItem,
  };
};

const normalizeSpeakerText = (text: string) => text.replace(/\s+/g, ' ').trim();

const splitTextByLength = (text: string, maxLength: number) => {
  const parts: string[] = [];
  let remaining = normalizeSpeakerText(text);

  while (remaining.length > maxLength) {
    let splitAt = remaining.lastIndexOf('. ', maxLength);
    if (splitAt < maxLength * 0.5) splitAt = remaining.lastIndexOf(' ', maxLength);
    if (splitAt < maxLength * 0.5) splitAt = maxLength;
    const part = remaining.slice(0, splitAt + 1).trim();
    if (part) parts.push(part);
    remaining = remaining.slice(splitAt + 1).trim();
  }

  if (remaining) parts.push(remaining);
  return parts;
};

const splitLongMark = (mark: TTSMark): TTSMark[] => {
  if (mark.text.length <= MAX_TTS_SEGMENT_CHARS) return [mark];

  let offset = mark.offset;
  return splitTextByLength(mark.text, MAX_TTS_SEGMENT_CHARS).map((text, index) => {
    const splitMark = {
      ...mark,
      name: `${mark.name}-${index}`,
      offset,
      text,
    };
    offset += text.length;
    return splitMark;
  });
};

export const collectSectionTTSMarks = async ({
  view,
  sectionIndex,
  primaryLang,
  preprocessSSML,
}: CollectSectionTTSMarksOptions) => {
  const section = view.book.sections?.[sectionIndex];
  if (!section?.createDocument) {
    return { plainText: '', marks: [] as TTSMark[] };
  }

  const doc = await section.createDocument();
  const { TTS } = await import('foliate-js/tts.js');
  const { textWalker } = await import('foliate-js/text-walker.js');
  const tts = new TTS(
    doc,
    textWalker,
    createRejectFilter({
      tags: ['rt', 'canvas', 'br'],
      classes: ['annotationLayer'],
      contents: [{ tag: 'a', content: /^[\[\(]?[\*\d]+[\)\]]?$/ }],
    }),
    () => {},
    'sentence',
  );

  const rawSSMLs: string[] = [];
  const first = tts.start();
  if (first) rawSSMLs.push(first);
  for (let i = 0; i < 10000; i++) {
    const next = tts.next();
    if (!next) break;
    rawSSMLs.push(next);
  }

  let plainText = '';
  let marks: TTSMark[] = [];
  for (let blockIndex = 0; blockIndex < rawSSMLs.length; blockIndex++) {
    const rawSSML = rawSSMLs[blockIndex]!;
    const ssml = (await preprocessSSML?.(rawSSML)) || rawSSML;
    const parsed = parseSSMLMarks(ssml, primaryLang);
    const offsetBase = plainText.length;
    plainText += parsed.plainText;
    marks.push(
      ...parsed.marks.map((mark) => ({
        ...mark,
        name: `${blockIndex}:${mark.name}`,
        offset: offsetBase + mark.offset,
      })),
    );
  }

  marks = applySpeakerAttribution(marks)
    .flatMap(splitLongMark)
    .filter((mark) => mark.text.trim().length > 0);
  return { plainText, marks };
};

export const buildPreparedAudioSignature = ({
  bookHash,
  section,
  marks,
  language,
  selectedNarratorVoice,
  speakerVoiceProfiles,
}: {
  bookHash: string;
  section: CurrentTocSection;
  marks: TTSMark[];
  language: string;
  selectedNarratorVoice: string;
  speakerVoiceProfiles: SpeakerVoiceProfile[];
}): PreparedAudioSignature => {
  const contentHash = md5(
    JSON.stringify(
      marks.map((mark) => ({
        text: mark.text,
        language: mark.language,
        speaker: mark.speaker || '',
        speakerId: mark.speakerId || '',
        speakerRole: mark.speakerRole || 'narrator',
      })),
    ),
  );

  return {
    bookHash,
    sectionId: section.sectionId,
    sectionHref: section.sectionHref,
    contentHash,
    geminiModelId: GEMINI_TTS_MODEL,
    language,
    selectedNarratorVoice: getNarratorVoice(selectedNarratorVoice),
    speakerVoiceProfileHash: getSpeakerVoiceProfileHash(speakerVoiceProfiles),
  };
};

export const getPreparedAudioSignatureHash = (signature: PreparedAudioSignature) =>
  md5(JSON.stringify(signature));

const getBookCacheDir = (bookHash: string) => `${CACHE_ROOT}/${normalizePathPart(bookHash)}`;

const getFinalDir = (signature: PreparedAudioSignature) =>
  `${getBookCacheDir(signature.bookHash)}/${getPreparedAudioSignatureHash(signature)}`;

const getTempDir = (signature: PreparedAudioSignature) =>
  `${getBookCacheDir(signature.bookHash)}/tmp/${getPreparedAudioSignatureHash(signature)}-${Date.now()}`;

const getManifestPath = (dir: string) => `${dir}/${MANIFEST_FILE}`;

const getSegmentExtension = (contentType: string) => {
  const base = contentType.split(';')[0]!.toLowerCase();
  if (base.includes('wav')) return 'wav';
  if (base.includes('mpeg') || base.includes('mp3')) return 'mp3';
  if (base.includes('ogg')) return 'ogg';
  if (base.includes('webm')) return 'webm';
  if (base.includes('mp4')) return 'mp4';
  return 'bin';
};

const signatureMatches = (a: PreparedAudioSignature, b: PreparedAudioSignature) =>
  a.bookHash === b.bookHash &&
  a.sectionId === b.sectionId &&
  a.sectionHref === b.sectionHref &&
  a.contentHash === b.contentHash &&
  a.geminiModelId === b.geminiModelId &&
  a.language === b.language &&
  a.selectedNarratorVoice === b.selectedNarratorVoice &&
  a.speakerVoiceProfileHash === b.speakerVoiceProfileHash;

const isAudioContentType = (contentType: string) =>
  contentType.toLowerCase().split(';')[0]!.startsWith('audio/');

const hasValidAudioBytes = (buffer: ArrayBuffer, contentType: string) => {
  if (!buffer.byteLength || !isAudioContentType(contentType)) return false;
  const base = contentType.toLowerCase().split(';')[0]!;
  if (!base.includes('wav') && !base.includes('wave')) return true;
  if (buffer.byteLength < WAV_HEADER_MIN_BYTES) return false;
  const bytes = new Uint8Array(buffer, 0, WAV_HEADER_MIN_BYTES);
  const riff = String.fromCharCode(...bytes.slice(0, 4));
  const wave = String.fromCharCode(...bytes.slice(8, 12));
  return riff === 'RIFF' && wave === 'WAVE';
};

const readBinary = async (appService: AppService, path: string) =>
  (await appService.readFile(path, 'Cache', 'binary')) as ArrayBuffer;

const safeDeleteDir = async (appService: AppService, path: string) => {
  try {
    if (await appService.exists(path, 'Cache')) {
      await appService.deleteDir(path, 'Cache', true);
    }
  } catch (error) {
    console.warn(`[TTS] Failed to delete prepared audio cache path "${path}":`, error);
  }
};

export const getPreparedSectionAudio = async (
  appService: AppService,
  signature: PreparedAudioSignature,
): Promise<PreparedSectionAudio | null> => {
  const dir = getFinalDir(signature);
  const manifestPath = getManifestPath(dir);
  if (!(await appService.exists(manifestPath, 'Cache'))) return null;

  try {
    const manifest = JSON.parse(
      (await appService.readFile(manifestPath, 'Cache', 'text')) as string,
    ) as PreparedAudioManifest;

    if (manifest.version !== 1 || !signatureMatches(manifest.signature, signature)) {
      return null;
    }

    const buffers = new Map<string, ArrayBuffer>();
    for (const segment of manifest.segments) {
      if (!segment.path || !segment.byteLength || !isAudioContentType(segment.contentType)) {
        return null;
      }
      if (!(await appService.exists(segment.path, 'Cache'))) return null;
      const buffer = await readBinary(appService, segment.path);
      if (buffer.byteLength !== segment.byteLength) return null;
      if (!hasValidAudioBytes(buffer, segment.contentType)) return null;
      buffers.set(segment.payloadHash, buffer);
    }

    const objectUrls = new Map<string, string>();
    return {
      manifest,
      getAudioUrlForPayload: async (payload) => {
        const payloadHash = getGeminiTTSPayloadHash(payload);
        const existing = objectUrls.get(payloadHash);
        if (existing) return existing;
        const segment = manifest.segments.find((segment) => segment.payloadHash === payloadHash);
        const buffer = buffers.get(payloadHash);
        if (!segment || !buffer) return null;
        const objectUrl = URL.createObjectURL(new Blob([buffer], { type: segment.contentType }));
        objectUrls.set(payloadHash, objectUrl);
        return objectUrl;
      },
      dispose: () => {
        for (const url of objectUrls.values()) {
          URL.revokeObjectURL(url);
        }
        objectUrls.clear();
      },
    };
  } catch (error) {
    console.warn('[TTS] Prepared section audio cache is invalid:', error);
    return null;
  }
};

export const deletePreparedSectionAudio = async (
  appService: AppService,
  signature: PreparedAudioSignature,
) => {
  await safeDeleteDir(appService, getFinalDir(signature));
};

export const generateSectionAudio = async ({
  appService,
  signature,
  marks,
  speakerVoiceProfiles,
  selectedNarratorVoice,
  rate,
  synthesizeSegment,
  onProgress,
}: GenerateSectionAudioOptions): Promise<PreparedAudioManifest> => {
  const signatureHash = getPreparedAudioSignatureHash(signature);
  const finalDir = getFinalDir(signature);
  const tempDir = getTempDir(signature);
  const tempSegments: Array<PreparedAudioSegmentManifest & { tempPath: string }> = [];
  let finalWriteStarted = false;
  let manifestWritten = false;

  try {
    onProgress?.({ generated: 0, total: marks.length });
    for (let index = 0; index < marks.length; index++) {
      const mark = marks[index]!;
      const voice = getVoiceForSpeaker(mark, speakerVoiceProfiles, selectedNarratorVoice);
      const payload: GeminiTTSPayload = {
        lang: mark.language,
        text: mark.text,
        voice,
        rate,
        speaker: mark.speaker,
      };
      const { blob, contentType } = await synthesizeSegment(payload, mark, index);
      if (!blob.size || !isAudioContentType(contentType || blob.type)) {
        throw new Error('Gemini TTS returned invalid prepared audio');
      }

      const buffer = await blob.arrayBuffer();
      if (!hasValidAudioBytes(buffer, contentType || blob.type)) {
        throw new Error('Gemini TTS returned corrupt prepared audio');
      }

      const extension = getSegmentExtension(contentType || blob.type);
      const tempPath = `${tempDir}/segments/${index}.${extension}`;
      await appService.writeFile(tempPath, 'Cache', buffer);
      tempSegments.push({
        index,
        markName: mark.name,
        textHash: md5(mark.text),
        payloadHash: getGeminiTTSPayloadHash(payload),
        path: `${finalDir}/segments/${index}.${extension}`,
        tempPath,
        contentType: contentType || blob.type,
        byteLength: buffer.byteLength,
        speakerId: mark.speakerId || 'narrator',
        voice,
        language: mark.language,
      });
      onProgress?.({ generated: index + 1, total: marks.length });
    }

    await safeDeleteDir(appService, finalDir);
    finalWriteStarted = true;
    for (const segment of tempSegments) {
      const buffer = await readBinary(appService, segment.tempPath);
      await appService.writeFile(segment.path, 'Cache', buffer);
    }

    const manifest: PreparedAudioManifest = {
      version: 1,
      signature,
      signatureHash,
      createdAt: Date.now(),
      speakerVoiceProfiles,
      segments: tempSegments.map(({ tempPath: _tempPath, ...segment }) => segment),
    };
    await appService.writeFile(getManifestPath(finalDir), 'Cache', JSON.stringify(manifest));
    manifestWritten = true;
    await safeDeleteDir(appService, tempDir);
    return manifest;
  } catch (error) {
    await safeDeleteDir(appService, tempDir);
    if (finalWriteStarted && !manifestWritten) {
      await safeDeleteDir(appService, finalDir);
    }
    throw error;
  }
};

export const createSectionAudioContext = ({
  bookHash,
  section,
  marks,
  language,
  selectedNarratorVoice,
}: {
  bookHash: string;
  section: CurrentTocSection;
  marks: TTSMark[];
  language: string;
  selectedNarratorVoice: string;
}) => {
  const narratorVoice = getNarratorVoice(selectedNarratorVoice);
  const speakerVoiceProfiles = buildSpeakerVoiceMap(marks, narratorVoice);
  const signature = buildPreparedAudioSignature({
    bookHash,
    section,
    marks,
    language,
    selectedNarratorVoice: narratorVoice,
    speakerVoiceProfiles,
  });
  return { speakerVoiceProfiles, signature };
};

export const createGeminiSectionSynthesizer = () => {
  const gemini = new GeminiSpeechTTS();
  return (payload: GeminiTTSPayload) => gemini.createAudioBlob(payload);
};
