package com.fdbase.mobile.push

import dagger.Binds
import dagger.Module
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
abstract class PushTransportModule {

    @Binds
    @Singleton
    abstract fun bindPushTransport(impl: FossUnifiedPushTransport): PushTransport
}
