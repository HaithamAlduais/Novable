import { describe, expect, test, vi } from 'vitest';
import { AppService } from '@/types/system';
import { FoliateView } from '@/types/view';
import {
  applySpeakerAttribution,
  buildPreparedAudioSignature,
  buildSpeakerVoiceMap,
  deletePreparedSectionAudio,
  extractCurrentTocSection,
  generateSectionAudio,
  getPreparedSectionAudio,
  parseSpeakerFromMark,
  parseSpeakerFromScriptText,
} from '@/services/tts';
import { CurrentTocSection } from '@/services/tts/preparedSectionAudio';
import { TTSMark } from '@/services/tts/types';

const wavBytes = () => {
  const bytes = new Uint8Array(44);
  bytes[0] = 82;
  bytes[1] = 73;
  bytes[2] = 70;
  bytes[3] = 70;
  bytes[8] = 87;
  bytes[9] = 65;
  bytes[10] = 86;
  bytes[11] = 69;
  return bytes.buffer;
};

class MemoryAppService {
  files = new Map<string, string | ArrayBuffer>();
  writes: string[] = [];

  key(path: string) {
    return `Cache:${path}`;
  }

  async readFile(path: string, _base: string, mode: 'text' | 'binary') {
    const value = this.files.get(this.key(path));
    if (value === undefined) throw new Error(`Missing file: ${path}`);
    if (mode === 'text') return value as string;
    return value as ArrayBuffer;
  }

  async writeFile(path: string, _base: string, content: string | ArrayBuffer | File) {
    this.writes.push(path);
    this.files.set(this.key(path), content as string | ArrayBuffer);
  }

  async exists(path: string) {
    const key = this.key(path);
    if (this.files.has(key)) return true;
    return [...this.files.keys()].some((fileKey) => fileKey.startsWith(`${key}/`));
  }

  async deleteDir(path: string) {
    const key = this.key(path);
    for (const fileKey of [...this.files.keys()]) {
      if (fileKey === key || fileKey.startsWith(`${key}/`)) {
        this.files.delete(fileKey);
      }
    }
  }
}

const asAppService = (service: MemoryAppService) => service as unknown as AppService;

const section: CurrentTocSection = {
  sectionIndex: 0,
  sectionId: 's1',
  sectionHref: 'chapter-1.xhtml',
  label: 'Chapter 1',
};

const marks: TTSMark[] = applySpeakerAttribution([
  { offset: 0, name: '0', text: 'HAMLET.', language: 'en' },
  { offset: 7, name: '1', text: 'To be, or not to be.', language: 'en' },
  { offset: 28, name: '2', text: '[Enter OPHELIA.]', language: 'en' },
  { offset: 44, name: '3', text: 'OPHELIA.', language: 'en' },
  { offset: 52, name: '4', text: 'Good my lord.', language: 'en' },
]);

const buildSignature = (selectedNarratorVoice = 'Kore') => {
  const profiles = buildSpeakerVoiceMap(marks, selectedNarratorVoice);
  const signature = buildPreparedAudioSignature({
    bookHash: 'book-hash',
    section,
    marks,
    language: 'en',
    selectedNarratorVoice,
    speakerVoiceProfiles: profiles,
  });
  return { profiles, signature };
};

describe('speaker parsing', () => {
  test('parses conservative script labels and rejects structural labels', () => {
    expect(parseSpeakerFromScriptText('HAMLET.')).toEqual({
      speakerId: 'hamlet',
      displayName: 'HAMLET',
    });
    expect(parseSpeakerFromScriptText('OPHELIA.')).toEqual({
      speakerId: 'ophelia',
      displayName: 'OPHELIA',
    });
    expect(parseSpeakerFromScriptText('ACT I.')).toBeNull();
    expect(parseSpeakerFromScriptText('SCENE II.')).toBeNull();
    expect(parseSpeakerFromScriptText('THE CASTLE.')).toBeNull();
    expect(parseSpeakerFromScriptText('[Enter HAMLET.]')).toBeNull();
  });

  test('uses metadata speaker fields before script text', () => {
    expect(
      parseSpeakerFromMark({
        offset: 0,
        name: '0',
        text: 'Any text',
        language: 'en',
        speaker: 'Ophelia',
        speakerId: 'character-9',
      }),
    ).toEqual({ speakerId: 'character-9', displayName: 'Ophelia' });
  });

  test('applies narrator fallback for labels and stage directions', () => {
    expect(marks[0]).toMatchObject({ speakerRole: 'narrator', speakerId: 'narrator' });
    expect(marks[1]).toMatchObject({ speakerRole: 'character', speakerId: 'hamlet' });
    expect(marks[2]).toMatchObject({ speakerRole: 'narrator', speakerId: 'narrator' });
    expect(marks[4]).toMatchObject({ speakerRole: 'character', speakerId: 'ophelia' });
  });

  test('builds deterministic voice profiles without assigning narrator voice to characters first', () => {
    const first = buildSpeakerVoiceMap(marks, 'Kore');
    const second = buildSpeakerVoiceMap([...marks].reverse(), 'Kore');

    expect(first).toEqual(second);
    expect(first[0]).toMatchObject({
      speakerId: 'narrator',
      geminiVoiceName: 'Kore',
      role: 'narrator',
    });
    expect(first.filter((profile) => profile.role === 'character')).toHaveLength(2);
    expect(
      first.some((profile) => profile.role === 'character' && profile.geminiVoiceName === 'Kore'),
    ).toBe(false);
  });
});

describe('section extraction', () => {
  test('extracts the active TOC section from href', () => {
    const view = {
      renderer: { primaryIndex: 0 },
      book: {
        toc: [{ id: 1, label: 'Scene 1', href: 'scene-1.xhtml', index: 1 }],
        sections: [{ id: 's0' }, { id: 's1', href: 'scene-1.xhtml' }],
        splitTOCHref: vi.fn(() => ['s1']),
      },
    } as unknown as FoliateView;

    expect(extractCurrentTocSection(view, { preferredHref: 'scene-1.xhtml' })).toMatchObject({
      sectionIndex: 1,
      sectionId: 's1',
      sectionHref: 'scene-1.xhtml',
      label: 'Scene 1',
    });
  });
});

describe('prepared section audio cache', () => {
  test('writes segment blobs before the manifest and reports progress', async () => {
    const appService = new MemoryAppService();
    const { profiles, signature } = buildSignature();
    const progress: Array<{ generated: number; total: number }> = [];

    await generateSectionAudio({
      appService: asAppService(appService),
      signature,
      marks: marks.slice(0, 2),
      speakerVoiceProfiles: profiles,
      selectedNarratorVoice: 'Kore',
      rate: 1,
      synthesizeSegment: vi.fn(async () => ({
        blob: new Blob([wavBytes()], { type: 'audio/wav' }),
        contentType: 'audio/wav',
      })),
      onProgress: (value) => progress.push(value),
    });

    expect(progress).toEqual([
      { generated: 0, total: 2 },
      { generated: 1, total: 2 },
      { generated: 2, total: 2 },
    ]);
    expect(appService.writes.at(-1)).toContain('manifest.json');
    await expect(
      getPreparedSectionAudio(asAppService(appService), signature),
    ).resolves.not.toBeNull();
  });

  test('requires exact manifest signature match and bypasses changed voice profiles', async () => {
    const appService = new MemoryAppService();
    const { profiles, signature } = buildSignature('Kore');
    await generateSectionAudio({
      appService: asAppService(appService),
      signature,
      marks: marks.slice(0, 1),
      speakerVoiceProfiles: profiles,
      selectedNarratorVoice: 'Kore',
      rate: 1,
      synthesizeSegment: async () => ({
        blob: new Blob([wavBytes()], { type: 'audio/wav' }),
        contentType: 'audio/wav',
      }),
    });

    const changedVoice = buildSignature('Puck').signature;
    expect(await getPreparedSectionAudio(asAppService(appService), signature)).not.toBeNull();
    expect(await getPreparedSectionAudio(asAppService(appService), changedVoice)).toBeNull();
  });

  test('invalidates missing or corrupt segment blobs instead of playing a partial section', async () => {
    const appService = new MemoryAppService();
    const { profiles, signature } = buildSignature();
    await generateSectionAudio({
      appService: asAppService(appService),
      signature,
      marks: marks.slice(0, 1),
      speakerVoiceProfiles: profiles,
      selectedNarratorVoice: 'Kore',
      rate: 1,
      synthesizeSegment: async () => ({
        blob: new Blob([wavBytes()], { type: 'audio/wav' }),
        contentType: 'audio/wav',
      }),
    });

    const segmentPath = [...appService.files.keys()].find((path) => path.includes('/segments/0.'));
    expect(segmentPath).toBeTruthy();
    appService.files.delete(segmentPath!);
    expect(await getPreparedSectionAudio(asAppService(appService), signature)).toBeNull();
  });

  test('cleans failed temporary generation without writing a manifest', async () => {
    const appService = new MemoryAppService();
    const { profiles, signature } = buildSignature();

    await expect(
      generateSectionAudio({
        appService: asAppService(appService),
        signature,
        marks: marks.slice(0, 2),
        speakerVoiceProfiles: profiles,
        selectedNarratorVoice: 'Kore',
        rate: 1,
        synthesizeSegment: vi.fn(async (_payload, _mark, index) => {
          if (index === 1) throw new Error('quota exceeded');
          return { blob: new Blob([wavBytes()], { type: 'audio/wav' }), contentType: 'audio/wav' };
        }),
      }),
    ).rejects.toThrow('quota exceeded');

    expect([...appService.files.keys()].some((path) => path.includes('/tmp/'))).toBe(false);
    expect([...appService.files.keys()].some((path) => path.includes('manifest.json'))).toBe(false);
  });

  test('deletes prepared audio for the active signature', async () => {
    const appService = new MemoryAppService();
    const { profiles, signature } = buildSignature();
    await generateSectionAudio({
      appService: asAppService(appService),
      signature,
      marks: marks.slice(0, 1),
      speakerVoiceProfiles: profiles,
      selectedNarratorVoice: 'Kore',
      rate: 1,
      synthesizeSegment: async () => ({
        blob: new Blob([wavBytes()], { type: 'audio/wav' }),
        contentType: 'audio/wav',
      }),
    });

    await deletePreparedSectionAudio(asAppService(appService), signature);
    expect(await getPreparedSectionAudio(asAppService(appService), signature)).toBeNull();
  });
});
