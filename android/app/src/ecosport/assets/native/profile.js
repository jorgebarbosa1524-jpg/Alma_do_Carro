/*
 * Perfil de fábrica: Ford EcoSport 2006 1.6 8V Zetec RoCam Flex, manual de 5 marchas (motorista: Jean).
 * Usado só na primeira abertura; tudo pode ser ajustado depois na Garagem e nas Configurações.
 */
window.__ALMA_PROFILE__ = {
  id: 'ecosport2006-jean',
  driverName: 'Jean',
  assistantName: 'Bolt',
  vehicle: {
    nickname: 'EcoSport',
    tech: {
      make: 'Ford',
      model: 'EcoSport',
      year: 2006,
      version: '1.6 8V Zetec RoCam Flex',
      displacementL: 1.6,
      cylinders: 4,
      fuelType: 'flex',
      aspiration: 'natural',
      transmission: 'manual',
      tankL: 45,
      redlineRpm: 6000,
      systemVoltage: 12,
      limits: { coolantWarn: 105, coolantCrit: 112, intakeWarn: 65 },
    },
    appearance: { silhouette: 'suv', color: '#B9C2CC' },
    notes: 'Motor Zetec RoCam 1.6 8V: 105 cv (gasolina) / 111 cv (etanol) a 5500 rpm, torque máximo a 4250 rpm. Tanque de 45 L.',
  },
  // Segundo carro do Jean: a Saveiro do serviço. Entra na Garagem sem trocar o carro ativo;
  // ele escolhe no seletor de veículo do painel. Viagens e dados ficam separados por carro.
  extraVehicles: [
    {
      key: 'saveiro-robust-2027',
      nickname: 'Saveiro',
      tech: {
        make: 'Volkswagen',
        model: 'Saveiro Robust',
        year: 2027,
        version: '1.6 MSI 16V Flex',
        displacementL: 1.6,
        cylinders: 4,
        fuelType: 'flex',
        aspiration: 'natural',
        transmission: 'manual',
        tankL: 55,
        redlineRpm: 6250,
        systemVoltage: 12,
      },
      appearance: { silhouette: 'pickup', color: '#FFFFFF' },
      notes: 'Carro do serviço. Motor EA211 1.6 MSI 16V: 116 cv (etanol) / 106 cv (gasolina) a 5750 rpm, 16,1 kgfm a 4000 rpm. Tanque de 55 L.',
    },
  ],
  // Ford dessa época costuma falar J1850 PWM: o ELM327 tenta esse primeiro e, se não for, procura sozinho.
  obd: { protocolHint: '1' },
};
