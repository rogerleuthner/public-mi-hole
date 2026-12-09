// Copyright © 2026 Roger B. Leuthner. All rights reserved.  This software is provided for informational and educational purposes. Use of this software does not imply endorsement by the author of any particular use or application. The author assumes no responsibility or liability for any damages or consequences arising from its use.

import { useEffect, useState } from 'react';

import App from './App';
import Updater from './updater/Updater';
import Filtering from './Filtering';

const UPDATER = '#/updater';
const FILTERING = '#/filtering';

export default function Root() {
  const [hash, setHash] = useState(window.location.hash);
  const showUpdater = hash === UPDATER;
  const [opened, setOpened] = useState(showUpdater);
  const showFiltering = hash === FILTERING;
  const [filteringOpened, setFilteringOpened] = useState(showFiltering);

  useEffect(() => {
    const onChange = () => setHash(window.location.hash);
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);

  if (showUpdater && !opened) setOpened(true);
  if (showFiltering && !filteringOpened) setFilteringOpened(true);

  // The dashboard unmounts when hidden, which stops its polling. The updater
  // stays mounted once opened, so leaving it does not lose a built database
  // or orphan an upload in progress.
  return (
    <>
      {!showUpdater && !showFiltering && <App />}
      {filteringOpened && (
        <div hidden={!showFiltering}>
          <Filtering active={showFiltering} />
        </div>
      )}
      {opened && (
        <div hidden={!showUpdater}>
          <Updater />
        </div>
      )}
    </>
  );
}
