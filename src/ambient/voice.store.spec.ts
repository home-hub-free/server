import { recordVoice, voiceByZone, __resetVoice } from "./voice.store";

describe("voice presence store", () => {
  beforeEach(() => __resetVoice());

  it("keeps who was heard where, and drops them after the TTL", () => {
    recordVoice({ zone: "cocina", id: "ana", name: "Ana", confidence: 0.8 }, 1000);
    expect(voiceByZone(2000).cocina).toEqual([{ id: "ana", name: "Ana", confidence: 0.8, heardAt: 1000 }]);
    expect(voiceByZone(1000 + 91_000).cocina).toBeUndefined();
  });

  it("a voice is in one room: the newest clip moves the person", () => {
    recordVoice({ zone: "cocina", id: "ana", name: "Ana" }, 1000);
    recordVoice({ zone: "sala", id: "ana", name: "Ana" }, 2000);
    const zones = voiceByZone(3000);
    expect(zones.cocina).toBeUndefined();
    expect(zones.sala.map((person) => person.id)).toEqual(["ana"]);
  });

  it("refuses a ping with no zone or no person", () => {
    expect(recordVoice({ zone: "cocina" })).toBeNull();
    expect(recordVoice({ id: "ana" })).toBeNull();
  });
});
