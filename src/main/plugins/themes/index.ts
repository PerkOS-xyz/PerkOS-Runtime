import { type Context, Service } from '@deepseek-ai/cordis'
import type { ThemeCatalogueResult } from '../../../shared/contract'
import type {} from '../../core/log'
import { ThemeCatalogue } from './catalogue'

declare module '@deepseek-ai/cordis' {
  interface Context {
    themes: Themes
  }
}

export class Themes extends Service {
  private readonly catalogue: ThemeCatalogue

  constructor(ctx: Context, config: { dataDir: string }) {
    super(ctx, 'themes')
    this.catalogue = new ThemeCatalogue(config.dataDir, fetch, (event, data) => {
      if (event !== 'themes.read') {
        ctx.get('log')?.error('io.step', 'themes catalogue ' + event, data['reason'], { expected: true, extra: { id: data['id'] } })
      }
    })
    ctx.effect(() => () => this.catalogue.dispose())
  }

  list(): Promise<ThemeCatalogueResult> {
    return this.catalogue.list()
  }
}
