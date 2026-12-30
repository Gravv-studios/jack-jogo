// Entrada do Jack Awards no Vercel: uma função só, que atende tudo o que começa com /api/.
import hosted from '../lib/hosted.js';

export default {
  fetch(request) {
    return hosted.fetch(request);
  },
};
