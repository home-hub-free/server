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

/** The house's small key/value settings (`kv_config`: houseData, zones). */
export const houseConfig = new ConfigRepo();

interface ISpeechPromise {
  text: string,
  resolve: (value: unknown) => void,
  reject: (reason?: any) => void
}

/**
 * The hub's announce sink: one place every spoken line of the hub goes through (timers and reminders, the morning
 * brief, printer reports, the weather tick). A line with a zone is handed to the satellite of that room
 * (`SATELLITE_AUDIO_URL`, the voice flow's `/satellite-announce`); a line with no zone, or with no transport
 * configured, is synthesized and played on the box's own speaker, one at a time.
 */
class Announcer {

  public tempDifferenceAnnouncements = {
    outsideHotterThanInside: false,
    outsideCoolerThanInside: false,
  }

  private speechQueue: ISpeechPromise[] = [];

  /**
   * @param text what to say
   * @param _force kept for callers; every line is spoken
   * @param zone the room to say it in (its satellite), when given
   * @param expectReply the line is a question: the satellite opens its mic for the answer after it plays
   *   (docs/VOICE_SATELLITE.md); ignored on the box speaker
   */
  say(text: string, _force?: boolean, zone?: string | null, expectReply?: boolean): Promise<boolean> {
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
   * a failed handoff resolves false rather than throwing.
   */
  private routeZonedAnnounce(text: string, zone: string, expectReply = false): Promise<boolean> {
    // Node 18+ global fetch (server tsconfig lib doesn't declare it — reach it off globalThis).
    const fetcher = (globalThis as any).fetch as undefined | ((url: string, init: any) => Promise<{ ok: boolean }>);
    if (!fetcher) return Promise.resolve(false);
    return fetcher(process.env.SATELLITE_AUDIO_URL as string, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // expectReply rides to the delivery flow, which flags the burst's LAST clip
      // `listen=1` so the satellite opens its mic for the answer (no wake name).
      body: JSON.stringify({ text, zone, expectReply }),
    })
      .then((response) => response.ok)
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
        console.error('[announce] tts-service failed:', err?.message || err);
        this.speechQueue.shift();
        promise.resolve(false);
        if (this.speechQueue.length) this.playQueue();
      });
  }
}

export const announcer = new Announcer();
