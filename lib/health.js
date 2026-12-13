const { STORAGE_MODE, HAS_UPSTASH } = require('./_db');

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.status(200).json({
    status: 'ok',
    control_plane: 'connected',
    engine: 'ML-KEM-768',
    storage: STORAGE_MODE,
    persistent: HAS_UPSTASH,
    aws_keys_used: false
  });
};
