import fs from 'fs';
import { ConfigRepo } from '../db/config.repo';
import { nodes } from '../handlers/node.handler';
import { synthesizeToFile } from '../clients/tts';
const player = require('play-sound')({});
const speechPath = './src/sounds/speech/say.wav';
const preSpeechSound =  './src/sounds/pre-notifier.mp3';

if (!fs.existsSync('./src/sounds/speech/')) {
  fs.mkdirSync('./src/sounds/speech/');
}

export const VAssistantDB = new ConfigRepo();

interface ISpeechPromise {
  text: string,
  resolve: (value: unknown) => void,
  reject: (reason?: any) => void
}

class VAssistant {  

  public tempDifferenceAnnouncements = {
    outsideHotterThanInside: false,
    outsideCoolerThanInside: false,
  }

  public latestSpeeches = [];

  private speechQueue: ISpeechPromise[] = [];
  private allowedSpeakTimeRanges = [];
  /**
   * 
   * @param allowedSpeakTimeRange Time range where the v-assistant is not allowed to give speecj
   * anouncements
   * formatted as [HH:MM-HH:MM, ...]
   */
  constructor(allowedSpeakTimeRanges?: string[]) {
    this.allowedSpeakTimeRanges = allowedSpeakTimeRanges;
  }

  /**
   * Handles the creating of the speech and queue (if necessary) for v-assistant's voice
   * @param text Text that will be read out-loud
   * @param force Force speech ignoring allowedSpeakTimeRanges validations
   * @param zone Optional target zone (PERCEPTION_TO_AGENT_PLAN §3.5). When a zone is given AND a
   *   satellite audio transport is configured (SATELLITE_AUDIO_URL — the node-red `satellite_audio`
   *   handoff), the line is spoken in THAT room instead of on the box. Until the satellite HW lands, a
   *   zoned line with no transport configured falls back to the box speaker (the zone is honored as far
   *   as software can today). This is the one zone-aware announce sink BOTH the agent's say/ask_user and
   *   the timer scheduler route through.
   * @param expectReply The line is a QUESTION to the user (the agent's ask_user): the satellite that
   *   plays it should open its mic for the answer afterwards — no wake name needed (follow-up listen,
   *   docs/VOICE_SATELLITE.md §4). Only meaningful with a zoned satellite delivery; the box-speaker
   *   fallback ignores it (the box has no per-zone mic gate to arm).
   */
  say(text: string, force?: boolean, zone?: string | null, expectReply?: boolean): Promise<boolean> {

    if (!this.isAllowedToSpeak() && !force) return Promise.resolve(false);

    this.latestSpeeches.push(new Date().toLocaleDateString() + ' ' + new Date().toLocaleTimeString() + (zone ? ` [${zone}]` : '') + ' ' + text);
    if (this.latestSpeeches.length > 10) {
      this.latestSpeeches.shift();
    }

    if (zone && process.env.SATELLITE_AUDIO_URL) {
      return this.routeZonedAnnounce(text, zone, !!expectReply);
    }

    return new Promise((resolve, reject) => {
      this.speechQueue.push({
        text: text,
        resolve: resolve,
        reject: reject
      });

      if (this.speechQueue.length === 1) {
        this.playQueue(true);
      }
    });
  }

  /**
   * Speak a line in a specific room via the satellite audio transport (the node-red `satellite_audio`
   * handoff at SATELLITE_AUDIO_URL). Best-effort + fire-and-forget like the rest of the announce path —
   * a failed handoff resolves false rather than throwing. The physical per-zone speaker is out of scope
   * here (the satellite HW); this plumbs the zone to that transport.
   */
  private routeZonedAnnounce(text: string, zone: string, expectReply = false): Promise<boolean> {
    // Node 18+ global fetch (server tsconfig lib doesn't declare it — reach it off globalThis).
    const f = (globalThis as any).fetch as undefined | ((url: string, init: any) => Promise<{ ok: boolean }>);
    if (!f) return Promise.resolve(false);
    return f(process.env.SATELLITE_AUDIO_URL as string, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // expectReply rides to the delivery flow, which flags the burst's LAST clip
      // `listen=1` so the satellite opens its mic for the answer (no wake name).
      body: JSON.stringify({ text, zone, expectReply }),
    })
      .then((r) => r.ok)
      .catch(() => false);
  }

  toggleCoolingDevices(value: boolean) {
    let toggledDevices = 0;
    let coolingDevices = nodes.filter((node) => node.category === 'evap-cooler');
    coolingDevices.forEach((device) => {
      let currentValue = device.value;
      device.autoTrigger(value);
      let newValue = device.value;
      if (currentValue !== newValue) toggledDevices++;
    });

    if (toggledDevices) {
      this.say('turned cooling devices ' + value ? 'on' : 'off');
    }
  }

  /**
   * Starts reading speeches in the queue
   * @param soundNotify Plays a notification-like sound before actually speaking
   */
  private playQueue(soundNotify?: boolean) {
    let promise = this.speechQueue[0];
    synthesizeToFile({ text: promise.text, outPath: speechPath })
      .then(() => {
        const playSpeech = () => {
          player.play(speechPath, () => {
            this.speechQueue.shift();
            promise.resolve(true);
            if (this.speechQueue.length) this.playQueue();
          });
        };
        if (soundNotify) {
          player.play(preSpeechSound, playSpeech);
        } else {
          playSpeech();
        }
      })
      .catch((err) => {
        // tts-service down or stub-503'd: drop the utterance, drain the queue.
        console.error('[v-assistant] tts-service failed:', err?.message || err);
        this.speechQueue.shift();
        promise.resolve(false);
        if (this.speechQueue.length) this.playQueue();
      });
  }

  private isAllowedToSpeak() {
    return true;
    if (this.allowedSpeakTimeRanges.length === 0) {
      return true;
    }

    let validCount = 0;
    let now = new Date();

    this.allowedSpeakTimeRanges.forEach((range) => {
      let ranges = range.split('-');
      let from: Date = this.parseTimeStringToDate(ranges[0]);
      let to: Date = this.parseTimeStringToDate(ranges[1]);

      const laterThanRangeStart = now.getTime() >= from.getTime();
      const earlierThanRangeEnd = now.getTime() <= to.getTime();
      if (laterThanRangeStart && earlierThanRangeEnd) {
        validCount++;
      }

      return validCount > 0
    });
  }

  private parseTimeStringToDate(time: string): Date {
    let date = new Date();
    let splitTime = time.split(':');
    let hours = parseInt(splitTime[0]);
    let minutes = 0;

    if (splitTime.length == 2) {
      minutes = parseInt(splitTime[1]);
    } 

    date.setHours(hours);
    date.setMinutes(minutes);

    return date;
  }
}

export const assistant = new VAssistant(['7:00-23:59']);
