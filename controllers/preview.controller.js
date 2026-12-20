// controllers/preview.controller.js
//
// Link previews (R6.6, decision D3): POST /api/previews {url} returns
// {url, title, description} for allowlisted hosts, fetched through the
// hardened proxy in services/preview.service.js. Every refusal maps
// to the same generic 400 so probing learns nothing about which check
// failed; the client treats any non-2xx as "no preview".

const { fetchPreview, PreviewError } = require('../services/preview.service');

async function getPreviewHandler(req, res) {
  const url = req.body?.url;
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ error: 'url required' });
  }
  try {
    const preview = await fetchPreview(url);
    return res.json(preview);
  } catch (e) {
    if (e instanceof PreviewError) {
      return res.status(400).json({ error: 'Preview unavailable' });
    }
    throw e;
  }
}

module.exports = { getPreviewHandler };
