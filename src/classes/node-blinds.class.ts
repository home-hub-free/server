import axios from "axios";
import { EVENT_TYPES, log } from "../logger";
import { Node } from "./node.class";

/** Blinds keep their extra positioning routes (ported from DeviceBlinds). */
export class NodeBlinds extends Node {
  private blindsAction(path: string, label: string): Promise<boolean> {
    if (!this.ip) {
      log(EVENT_TYPES.error, [`Node without IP address: ${this.name}`]);
      return Promise.resolve(false);
    }
    return axios.get(`http://${this.ip}${path}`).then(() => {
      log(EVENT_TYPES.device_triggered, [`${label}, ${this.name}, ${this.value}`]);
      return true;
    });
  }

  spin() {
    return this.blindsAction("/spin", "Blinds spinned");
  }
  setHomeValue() {
    return this.blindsAction("/home-position", "Blinds Homed");
  }
  setLimitValue() {
    return this.blindsAction("/set-limit", "Blinds Limit Set");
  }
  switchDirection() {
    return this.blindsAction("/switch-direction", "Blinds Switch direction");
  }
}
