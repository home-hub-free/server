import { Express } from 'express';
import { assistant, VAssistantDB } from '../v-assistant/v-assistant.class';
import { requireAuth } from '../auth/middleware';

export function initVAssistantRoutes(app: Express) {

  app.post('/emma-say', (request, response) => {
    // `zone` (optional) routes the line to that room's satellite when configured (else the box) — the
    // one zone-aware announce sink for both the agent's say/ask_user and the scheduler (PLAN §3.5).
    // `expectReply` (optional, ask_user) makes that satellite open its mic for the answer after the
    // line plays — follow-up listen, no wake name needed (docs/VOICE_SATELLITE.md §4).
    const zone = typeof request.body?.zone === 'string' ? request.body.zone : undefined;
    const expectReply = request.body?.expectReply === true;
    assistant.say(request.body.text, true, zone, expectReply).catch((err) => {
      response.send(err);
    }).finally(() => response.send(true));
  });

  app.post("/update-house-data", requireAuth, (request, response) => {
    const { property, value } = request.body;
    const houseData = VAssistantDB.get('houseData') || {};
    if (value === 'null') {
      houseData[property] = null;
    } else {
      houseData[property] = value;
    }

    VAssistantDB.set('houseData', houseData);
    response.send(true);
  });
}