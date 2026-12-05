// src/routes/analytics.ts
import { Router } from 'express';
import geoip from 'geoip-lite';
import { bq } from '../services/bigquery.service';

const router = Router();
const DATASET_NAME = 'theme_park_queues';

router.post('/track', async (req, res) => {
  try {
    const { eventType, parkId, parkName, tabName, sessionId, consent } = req.body;

    // Só registra evento e localização se o usuário consentiu explicitamente
    if (consent !== 'granted') {
      return res.status(204).send();
    }

    // Captura o IP real considerando o trust proxy do Render
    const ipHeader = req.headers['x-forwarded-for'];
    const cleanIp = Array.isArray(ipHeader)
      ? ipHeader[0]
      : ipHeader
        ? ipHeader.split(',')[0].trim()
        : req.socket.remoteAddress;

    let country = 'Unknown';
    let city = 'Unknown';

    // Lookup local em memória via geoip-lite (não envia IP para terceiros e não salva o IP)
    if (cleanIp && cleanIp !== '127.0.0.1' && cleanIp !== '::1') {
      const geo = geoip.lookup(cleanIp);
      if (geo) {
        country = geo.country || 'Unknown';
        city = geo.city || geo.region || 'Unknown';
      }
    }

    const row = {
      timestamp: new Date().toISOString(),
      event_type: eventType,
      park_id: parkId || null,
      park_name: parkName || null,
      tab_name: tabName || null,
      country,
      city,
      session_id: sessionId || 'anonymous',
    };

    await bq.dataset(DATASET_NAME).table('user_events').insert([row]);

    return res.status(204).send();
  } catch (error) {
    console.error('Erro ao registrar analytics:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;