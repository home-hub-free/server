import { Express, Request, Response } from 'express';
import { houseConfig } from '../announce/announcer';
import { requireAuth } from '../auth/middleware';

function updateHouseData(request: Request, response: Response) {
  const { property, value } = request.body;
  const houseData = houseConfig.get('houseData') || {};
  if (value === 'null') {
    houseData[property] = null;
  } else {
    houseData[property] = value;
  }

  houseConfig.set('houseData', houseData);
  response.send(true);
}

export function initHouseDataRoutes(app: Express) {
  app.post("/update-house-data", requireAuth, updateHouseData);
}