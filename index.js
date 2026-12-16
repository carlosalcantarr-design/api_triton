const express = require('express');
const app = express();
app.use(express.json());

// Token de prueba (cámbialo por el que acuerdes con el proveedor)
const API_TOKEN = 'MI_TOKEN_SECRETO_123';

// Simulación en memoria de tus 2 tablas SQL
let solicitudes = [
  {
    SCB_id: 1,
    SCB_folio_referencia: 'PATIO08',
    eqp_ID: '89AB5KFREIGHTLINER',
    SCB_tipo: 'DIESEL',
    SCB_litros_autorizados: 150.0,
    SCB_litros_despachados: 0.0,
    SCB_status_referencia: 'Abierto'
  }
];

let despachos = [];

// Función auxiliar para quitar acentos y pasar a mayúsculas ("Diésel" -> "DIESEL")
const normalizarTipo = (texto = '') =>
  texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim();

// =========================================================================
// ENDPOINT EXTRA PARA TUS PRUEBAS: Simula el INSERT de tu sistema
// =========================================================================
app.post('/api/solicitudes', (req, res) => {
  const { folioReferencia, unidadAsignada, tipo, litrosAutorizados } = req.body;
  const nueva = {
    SCB_id: solicitudes.length + 1,
    SCB_folio_referencia: folioReferencia || 'PATIO08',
    eqp_ID: unidadAsignada || '89AB5KFREIGHTLINER',
    SCB_tipo: normalizarTipo(tipo || 'DIESEL'),
    SCB_litros_autorizados: Number(litrosAutorizados || 150),
    SCB_litros_despachados: 0.0,
    SCB_status_referencia: 'Abierto'
  };
  solicitudes.push(nueva);
  res.json({ mensaje: 'Solicitud creada para prueba', solicitud: nueva });
});

// =========================================================================
// WEBHOOK 1 (GET): La bomba consulta el QR antes de despachar
// =========================================================================
app.get('/v1/public/cargas/referencias/:folioReferencia/:tipo/:idDispositivo/:apiToken', (req, res) => {
  const { folioReferencia, tipo, apiToken } = req.params;

  // 1. Validar Token
  if (apiToken !== API_TOKEN) {
    return res.json({ codigo: '300', mensaje: 'Api Token no valido', datos: null });
  }

  // 2. Validar Tipo
  const tipoNorm = normalizarTipo(tipo);
  if (tipoNorm !== 'DIESEL' && tipoNorm !== 'UREA') {
    return res.json({ codigo: '302', mensaje: 'Tipo no valido. Se espera DIESEL o UREA', datos: null });
  }

  // 3. Buscar la solicitud abierta más reciente para ese QR fijo
  const solicitud = [...solicitudes]
    .reverse()
    .find(s => s.SCB_folio_referencia === folioReferencia && s.SCB_tipo === tipoNorm && s.SCB_status_referencia === 'Abierto');

  if (!solicitud) {
    return res.json({
      codigo: '309',
      mensaje: 'Referencia cerrada. No es posible cargar más litros.',
      datos: null
    });
  }

  const litrosDisponibles = Number((solicitud.SCB_litros_autorizados - solicitud.SCB_litros_despachados).toFixed(2));

  if (litrosDisponibles <= 0) {
    return res.json({
      codigo: '310',
      mensaje: 'Referencia abierta sin litros disponibles. No es posible cargar más litros.',
      datos: null
    });
  }

  // 4. Responder 200 para liberar la bomba
  return res.json({
    codigo: '200',
    mensaje: 'Referencia abierta con litros disponibles',
    datos: {
      folioReferencia: solicitud.SCB_folio_referencia,
      litrosAutorizados: solicitud.SCB_litros_autorizados,
      litrosDespachados: solicitud.SCB_litros_despachados,
      litrosDisponibles: litrosDisponibles,
      unidadAsignada: solicitud.eqp_ID,
      statusReferencia: solicitud.SCB_status_referencia
    }
  });
});

// =========================================================================
// WEBHOOK 2 (POST): La bomba reporta los litros despachados al terminar
// =========================================================================
app.post('/v1/public/cargas/Referencias/:folioReferencia', (req, res) => {
  const { folioReferencia } = req.params;
  const body = req.body;

  // 1. Validar Token
  if (body.apiToken !== API_TOKEN) {
    return res.json({ codigo: '300', mensaje: 'Api Token no valido', datos: null });
  }

  // 2. Validar Tipo
  const tipoNorm = normalizarTipo(body.tipo);
  if (tipoNorm !== 'DIESEL' && tipoNorm !== 'UREA') {
    return res.json({ codigo: '302', mensaje: 'Tipo no valido. Se espera DIESEL o UREA', datos: null });
  }

  // 3. Evitar folios duplicados (Dispositivo + Folio)
  const duplicado = despachos.find(
    d => d.DBB_id_dispositivo === String(body.idDispositivo) && d.DBB_folio_despacho === String(body.folioDespacho)
  );
  if (duplicado) {
    return res.json({ codigo: '306', mensaje: 'Folio de despacho no valido o duplicado.', datos: null });
  }

  // 4. Buscar la solicitud abierta
  const solicitud = [...solicitudes]
    .reverse()
    .find(s => s.SCB_folio_referencia === folioReferencia && s.SCB_tipo === tipoNorm && s.SCB_status_referencia === 'Abierto');

  if (!solicitud) {
    return res.json({ codigo: '309', mensaje: 'Referencia cerrada. No es posible cargar más litros.', datos: null });
  }

  // Acepta tanto "litrosDespachados" como "litros Despachados" (por el espacio en la doc)
  const litros = Number(body.litrosDespachados ?? body['litros Despachados']);
  if (isNaN(litros) || litros <= 0) {
    return res.json({ codigo: '304', mensaje: 'Litros no válidos.', datos: null });
  }

  // 5. Guardar en Tabla 2 (Despachos) y cerrar Tabla 1 (Solicitudes)
  const nuevoDespacho = {
    DBB_id: despachos.length + 1,
    SCB_id: solicitud.SCB_id,
    DBB_folio_despacho: String(body.folioDespacho),
    DBB_id_dispositivo: String(body.idDispositivo),
    DBB_litros_despachados: litros,
    DBB_fecha_despacho: body.fechaDespacho
  };
  despachos.push(nuevoDespacho);

  solicitud.SCB_litros_despachados = Number((solicitud.SCB_litros_despachados + litros).toFixed(2));
  solicitud.SCB_status_referencia = 'Cerrado'; // Bloquea el QR fijo hasta nueva solicitud

  return res.json({
    codigo: '200',
    mensaje: 'Referencia actualizada correctamente',
    datos: {
      folioReferencia: solicitud.SCB_folio_referencia,
      tipo: tipoNorm,
      unidadAsignada: solicitud.eqp_ID,
      litrosDespachados: String(litros),
      idCarga: nuevoDespacho.DBB_id
    }
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`API Triton escuchando en puerto ${PORT}`));