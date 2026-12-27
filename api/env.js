module.exports = (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).send(`GOOGLE_CLIENT_ID=${process.env.GOOGLE_CLIENT_ID || ''}\n`);
};
