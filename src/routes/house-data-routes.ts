import { Express } from 'express';
import { houseConfig } from '../announce/announcer';
import { requireAuth } from '../auth/middleware';

export function initHouseDataRoutes(app: Express) {
  app.post("/update-house-data", requireAuth, (request, response) => {
    const { property, value } = request.body;
    const houseData = houseConfig.get('houseData') || {};
    if (value === 'null') {
      houseData[property] = null;
    } else {
      houseData[property] = value;
    }

    houseConfig.set('houseData', houseData);
    response.send(true);
  });
}